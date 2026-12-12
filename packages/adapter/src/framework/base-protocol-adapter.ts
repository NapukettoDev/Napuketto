/**
 * BaseProtocolAdapter：协议适配器骨架（只写一次，各协议薄映射）
 *
 * 生命周期：start（校验配置 → 协议层初始化 → 启动传输）→ stop。
 * 请求分发：协议层把 network 的 onRequest 绑定到 `handleRequest`。
 * 事件广播：协议层翻译 kernel 事件后经 `broadcastEvent` 推给 network。
 */

import { ConfigBase, type ConfigSchema, isRecord } from "@napuketto/kernel";
import { EventBroadcaster } from "@napuketto/network";

/**
 * 协议配置输入：`ConfigBase` 实例（loader seed 装配）或 Plain Object（嵌入式
 * 调用方最常写的形态）。`undefined` = 全空配置（schema 缺省值兜底）。
 *
 * 注意：不再并 `Record<string, unknown>` 兜底——那一项会让任意对象绕过
 * `Partial<TConfig>` 的字段约束（连别的协议的 `ConfigBase` 也能塞进来）。
 */
export type ProtocolConfigInput<TConfig> = ConfigBase<TConfig> | Partial<TConfig> | undefined;

/**
 * 是否为 ConfigBase 实例/鸭子类型（单测常注入带 `load()` 的 mock）。
 *
 * 鸭子类型只用于「已有 `load()` 的实例」，`load()` 自身负责 schema 校验；
 * Plain Object 一律走下方内存 seed 分支（强制 `schema.parse`）。
 */
function isConfigBaseLike<TConfig>(value: unknown): value is ConfigBase<TConfig> {
    return isRecord(value) && typeof value["load"] === "function";
}

/**
 * 解析协议配置，消除「必须先 new ProtocolConfig(...)」的装配门槛：
 *  - 传入 ConfigBase 实例（或带 `load()` 的鸭子类型）→ 原样透传；
 *  - 传入 Plain Object / undefined → 自动包装成内存 seed 的 ConfigBase
 *    （`path: "<inline>"`，不读盘不写盘，schema 校验 + 缺省值兜底）。
 *
 * @param configOrInput 配置实例 / 普通配置对象 / undefined
 * @param schema 协议 zod schema
 * @param defaults 缺省值（通常 `schema.parse({})`）
 */
export function resolveProtocolConfig<TConfig>(
    configOrInput: ProtocolConfigInput<TConfig>,
    schema: ConfigSchema<TConfig>,
    defaults: TConfig,
): ConfigBase<TConfig> {
    if (isConfigBaseLike<TConfig>(configOrInput)) {
        return configOrInput;
    }
    return new ConfigBase<TConfig>({
        path: "<inline>",
        schema,
        defaults,
        seed: schema.parse(configOrInput ?? {}),
    });
}

/**
 * 适配器生命周期钩子：由协议层实现（配置校验、初始化、资源清理）。
 * @typeParam TConfig - 协议配置类型（与 BaseProtocolAdapter 的 TConfig 对齐，
 * onStart/onReload 强类型透传，协议层不再手动收窄）
 */
export interface ProtocolHooks<TConfig = unknown> {
    /** 配置校验通过后初始化（如建立 kernel 事件订阅）。 */
    onStart: (config: TConfig) => Promise<void>;
    /** 停止时清理资源（退订、关闭传输等）。 */
    onStop: () => Promise<void>;
    /** 配置热更新。 */
    onReload: (config: TConfig) => Promise<void>;
}

type Operation = "start" | "stop" | "reload";

interface LifecycleOperation {
    kind: Operation;
    result: Promise<void>;
}

/**
 * 协议适配器骨架。
 * @typeParam TConfig - 协议配置类型
 */
export abstract class BaseProtocolAdapter<TConfig> {
    abstract readonly protocol: string;

    protected readonly config: ConfigBase<TConfig>;
    protected readonly hooks: ProtocolHooks<TConfig>;
    private readonly broadcaster: EventBroadcaster | undefined;
    private state: "stopped" | "running" | "cleanup" = "stopped";
    private tail: LifecycleOperation | undefined;

    constructor(opts: {
        config: ConfigBase<TConfig>;
        hooks: ProtocolHooks<TConfig>;
        broadcaster?: EventBroadcaster | undefined;
    }) {
        this.config = opts.config;
        this.hooks = opts.hooks;
        // 缺省内部广播器：嵌入式调用方不必显式装配（传输注册后自然生效）。
        this.broadcaster = opts.broadcaster ?? new EventBroadcaster();
    }

    start(): Promise<void> {
        return this.enqueue("start");
    }

    stop(): Promise<void> {
        return this.enqueue("stop");
    }

    reload(): Promise<void> {
        return this.enqueue("reload");
    }

    private enqueue(kind: Operation): Promise<void> {
        if (kind !== "reload" && this.tail?.kind === kind) {
            return this.tail.result;
        }
        const previous = this.tail?.result ?? Promise.resolve();
        // 前一操作的拒绝交给其调用方，仍按调用顺序执行后续请求。
        const run = () => this.transition(kind);
        const result = previous.then(run, run).finally(() => {
            if (this.tail?.result === result) {
                this.tail = undefined;
            }
        });
        this.tail = { kind, result };
        return result;
    }

    private async transition(kind: Operation): Promise<void> {
        if (kind === "stop") {
            await this.cleanup();
            return;
        }
        if (kind === "reload" && this.state !== "running") {
            return;
        }
        if (kind === "start") {
            if (this.state === "running") {
                return;
            }
            await this.cleanup();
        }

        // 配置读失败时，旧传输和订阅尚未变化。
        const config = await this.config.load();
        this.state = "cleanup";
        try {
            if (kind === "start") {
                await this.hooks.onStart(config);
            } else {
                await this.hooks.onReload(config);
            }
            this.state = "running";
        } catch (error) {
            try {
                await this.cleanup();
            } catch {
                // 保留原始异常和待清理状态，后续 stop/start 会重试，不能覆盖尚未释放的句柄。
            }
            throw error;
        }
    }

    private async cleanup(): Promise<void> {
        if (this.state === "stopped") {
            return;
        }
        this.state = "cleanup";
        await this.hooks.onStop();
        this.state = "stopped";
    }

    /** 广播协议事件给所有 network 适配器。 */
    protected broadcastEvent<T>(event: T): void {
        this.broadcaster?.emit(event);
    }

    /** 获取广播器（传输装配等内部使用；缺省返回内部实例）。 */
    protected getBroadcaster(): EventBroadcaster | undefined {
        return this.broadcaster;
    }

    /** 释放：等价 stop（幂等）。 */
    async dispose(): Promise<void> {
        await this.stop();
    }

    /** `await using adapter = ...` 自动释放。 */
    async [Symbol.asyncDispose](): Promise<void> {
        await this.stop();
    }
}
