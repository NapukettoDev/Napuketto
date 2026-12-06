/**
 * NapukettoKurobridgeAdapter：kurobridge-ws 1.0.0 协议适配器
 *
 * 出链路：kernel 群消息 → 降级 → 绑定过滤 → chat/command 帧；入链路：服务端帧
 * → 模板渲染 → kernel 群文本发送。本类只做协调（构造装配 / 连接建立与启停 /
 * 公共查询面）：订阅接线在 event-pipeline.ts，域处理在 inbound/，共享状态在
 * session.ts。纯客户端出向协议，不发协议事件给 network 广播器。
 */
import { randomUUID } from "node:crypto";
import type { MsgEventChannel } from "@napuketto/kernel";
import { kernelError } from "@napuketto/kernel";
import { BaseProtocolAdapter, type ConfigBase, resolveProtocolConfig } from "../framework/index.js";
import { readAdapterVersion } from "../internal/adapter-version.js";
import {
    type KurobridgeConfig,
    kurobridgeConfigDefaults,
    kurobridgeConfigSchema,
} from "./config.js";
import type { KurobridgeConnectionOptions, KurobridgeLogger } from "./connection.js";
import { KurobridgeConnection } from "./connection.js";
import { KurobridgeEventPipeline } from "./event-pipeline.js";
import { KurobridgeMessageHandler } from "./inbound/message.js";
import { KurobridgeServerFrameHandler } from "./inbound/server-frames.js";
import type { StatusBody } from "./schema.js";
import { PROTOCOL_VERSION } from "./schema.js";
import { KurobridgeSession } from "./session.js";
import type { KurobridgeConnFace, KurobridgeMsgApi, ReceiveLogFilterHolder } from "./types.js";

// 契约再导出（保持 adapter.ts 既有导入坐标不变）：三型同时由协议 barrel 对外导出。
export type { KurobridgeConnFace, KurobridgeMsgApi, ReceiveLogFilterHolder } from "./types.js";

/** 适配器构造参数。 */
export interface KurobridgeAdapterOptions {
    /** 协议配置：`ConfigBase` 实例或 Plain Object（url 必填由 schema 校验）。 */
    config: ConfigBase<KurobridgeConfig> | Partial<KurobridgeConfig>;
    msgChannel: MsgEventChannel;
    msgApi: KurobridgeMsgApi;
    self: { uin: string; nickname: string };
    /**
     * 接收行绑定过滤 holder：握手/绑定表更新时填充 current
     * （群频道按绑定表判定，私聊恒放行），停止/终止时清空；与 loader msg-log
     * 的 ReceiveLogFilter 结构契约（adapter 包不依赖 loader，自研同构描述）。
     */
    receiveFilter?: ReceiveLogFilterHolder | undefined;
    /** 日志（缺省静默）。 */
    logger?: KurobridgeLogger | undefined;
}

/** kurobridge 协议适配器。 */
export class NapukettoKurobridgeAdapter extends BaseProtocolAdapter<KurobridgeConfig> {
    readonly protocol = "kurobridge";

    private readonly selfUin: string;
    private readonly log: KurobridgeLogger | undefined;
    /** 会话共享状态（绑定集 / pending 表 / status 快照 / 接收过滤）。 */
    private readonly session: KurobridgeSession;
    /** QQ 消息 → 出站帧域处理（经 pipeline 订阅路由）。 */
    private readonly message: KurobridgeMessageHandler;
    /** 服务端帧 → QQ 文本域处理（连接回调直连）。 */
    private readonly frames: KurobridgeServerFrameHandler;
    private readonly pipeline: KurobridgeEventPipeline;
    private connection: KurobridgeConnection | null = null;
    /** 当前生效配置（收链路取 commandPrefix 等；onStart/onReload 刷新）。 */
    private currentConfig: KurobridgeConfig | null = null;

    constructor(opts: KurobridgeAdapterOptions) {
        const config = resolveProtocolConfig(
            opts.config,
            kurobridgeConfigSchema,
            kurobridgeConfigDefaults(),
        );
        super({
            config,
            hooks: {
                onStart: (config) => this.startKurobridge(config),
                onStop: () => this.stopAll(),
                onReload: (config) => this.reloadKurobridge(config),
            },
        });
        this.selfUin = String(opts.self.uin);
        this.log = opts.logger;
        const conn: KurobridgeConnFace = {
            send: (frame) => this.connection?.send(frame) === true,
            isEstablished: () => this.connection?.isEstablished() ?? false,
        };
        this.session = new KurobridgeSession({
            receiveFilter: opts.receiveFilter,
            logger: opts.logger,
        });
        this.message = new KurobridgeMessageHandler({
            selfUin: this.selfUin,
            currentConfig: () => this.currentConfig,
            conn,
            session: this.session,
            logger: opts.logger,
        });
        this.frames = new KurobridgeServerFrameHandler({
            msgApi: opts.msgApi,
            requireConfig: () => this.requireConfig(),
            session: this.session,
            logger: opts.logger,
        });
        this.pipeline = new KurobridgeEventPipeline({
            msgChannel: opts.msgChannel,
            message: this.message,
            logger: opts.logger,
        });
    }

    /** 最近一帧 status 快照（仅缓存；无帧时 null）。 */
    getLastStatus(): StatusBody | null {
        return this.session.lastStatus;
    }

    /** 最近一次缓存的在线玩家名列表（来自 status.players 或 query players；无数据时 null）。 */
    getLastPlayers(): readonly string[] | null {
        return this.session.lastPlayers;
    }

    /** 连接是否已建立（hello_ack ok 后为 true）。 */
    isConnected(): boolean {
        return this.connection?.isEstablished() ?? false;
    }

    /** 发起 query 请求（status / bindings / players）。 */
    query(kind: "status" | "bindings" | "players"): boolean {
        const conn = this.connection;
        if (conn === null || !conn.isEstablished()) {
            return false;
        }
        const id = randomUUID();
        const sent = conn.send({ type: "query", id, body: { kind } });
        if (sent) this.session.trackQuery(id, kind);
        return sent;
    }

    /** 启动：建连接（异步握手，日志可见）+ 订阅 kernel 消息。 */
    private async startKurobridge(config: KurobridgeConfig): Promise<void> {
        this.currentConfig = config;
        this.session.resetForStart();
        const packageVersion = resolvePackageVersion(this.log);
        const hello: KurobridgeConnectionOptions["hello"] = {
            peerId: this.selfUin,
            platform: "qq",
            version: packageVersion ?? "unknown",
            protocolVersion: PROTOCOL_VERSION,
            client: config.client ?? resolveDefaultClient(packageVersion),
        };
        if (config.token !== "") {
            hello.token = config.token;
        }
        const connOptions: KurobridgeConnectionOptions = {
            url: config.url,
            hello,
            pingIntervalMs: config.pingIntervalMs,
            helloTimeoutMs: 10_000,
            retryBaseDelayMs: 1_000,
            retryMaxDelayMs: 60_000,
            onEstablished: (ack) => {
                // 握手成功：清上一连接 pending 表 + 绑定集整体替换为服务端快照
                this.session.clearPending();
                this.session.applyBindings(ack.channelBindings);
            },
            onFrame: (msg) => this.frames.handle(msg),
            onEnded: (reason) => {
                // 连接永久停止（1002/1008/hello_ack 拒绝）：清 pending 与接收过滤
                this.session.clearPending();
                this.session.clearReceiveFilter();
                this.log?.error({ reason }, "kurobridge: 连接终止");
            },
        };
        if (this.log !== undefined) {
            connOptions.logger = this.log;
        }
        this.connection = new KurobridgeConnection(connOptions);
        this.connection.start();
        this.pipeline.subscribe();
    }

    /** 配置热更新：停旧连接/退订 → 按新配置重建（对齐 satori reloadTransports）。 */
    private async reloadKurobridge(config: KurobridgeConfig): Promise<void> {
        await this.stopAll();
        await this.startKurobridge(config);
    }

    /** 当前生效配置（收链路保证已 start）。 */
    private requireConfig(): KurobridgeConfig {
        const config = this.currentConfig;
        if (config === null) {
            throw kernelError("kurobridge: 配置未初始化（适配器未启动）", "INVALID_STATE");
        }
        return config;
    }

    /** 停止：退订 + 清 pending 表与接收过滤 + 关连接。 */
    private async stopAll(): Promise<void> {
        this.pipeline.unsubscribeAll();
        this.session.clearPending();
        this.session.clearReceiveFilter();
        this.connection?.stop();
        this.connection = null;
    }
}

/** best-effort 读取 adapter 包版本；失败 debug 留痕。 */
function resolvePackageVersion(log?: KurobridgeLogger): string | null {
    const version = readAdapterVersion();
    if (version === null) {
        log?.debug(
            {},
            "kurobridge: package.json 版本探测失败，hello.client 降级为 napuketto（不带版本）",
        );
    }
    return version;
}

/** hello.client 缺省身份：napuketto/<版本>（取不到版本则 napuketto）。 */
function resolveDefaultClient(version: string | null): string {
    return version === null ? "napuketto" : `napuketto/${version}`;
}
