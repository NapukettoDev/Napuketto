/**
 * 运行时反射探测基础工具：listMethods（反射枚举原型链上的方法名，去重、去构造器）与
 * tryCall（安全调用拿返回值，失败记录错误、不中断探测）。
 */

import { basename, join, resolve } from "node:path";
import process from "node:process";
import { kernelError, resolveSandboxWritePath } from "../../infra/index.js";
import { isPathWithin } from "../../infra/path-boundary.js";
import { getOwnProp, isCallable } from "../../infra/type-guards.js";

/** 反射枚举一个对象原型链上的方法名（去重、去构造器）。 */
export function listMethods(obj: unknown): string[] {
    if (obj === null || obj === undefined) {
        return [];
    }
    const names = new Set<string>();
    collectPrototypeNames(obj, names);
    collectOwnNames(obj, names);
    return [...names].sort();
}

/** 收集原型链上的属性名（到 Object/Function.prototype 为止，去构造器）。 */
function collectPrototypeNames(obj: unknown, names: Set<string>): void {
    let proto = Object.getPrototypeOf(obj);
    while (isProbeProto(proto)) {
        for (const name of Object.getOwnPropertyNames(proto)) {
            if (name !== "constructor") {
                names.add(name);
            }
        }
        proto = Object.getPrototypeOf(proto);
    }
}

/** 是否仍需遍历的原型（非 Object/Function.prototype 且非空）。 */
function isProbeProto(proto: object | null): proto is object {
    return proto !== null && proto !== Object.prototype && proto !== Function.prototype;
}

/** 收集自有属性名（去构造器）。 */
function collectOwnNames(obj: unknown, names: Set<string>): void {
    for (const name of Object.getOwnPropertyNames(obj)) {
        if (name !== "constructor") {
            names.add(name);
        }
    }
}

/** 安全调用：尝试调用方法拿返回值，失败记录错误（不中断探测）。 */
export function tryCall(
    obj: unknown,
    name: string,
): { ok: boolean; value?: unknown; error?: string } {
    try {
        const fn = getOwnProp(obj, name);
        if (!isCallable(fn)) {
            return { ok: false, error: `not a function (typeof=${typeof fn})` };
        }
        const value = fn.call(obj);
        return { ok: true, value };
    } catch (e) {
        let message = String(e);
        if (e instanceof Error) {
            message = e.message;
        }
        return { ok: false, error: message };
    }
}

/** 服务 getter 判定（get*Service 命名约定）。 */
export function isServiceGetter(name: string): boolean {
    return name.startsWith("get") && name.endsWith("Service");
}

/** 校验纯文件名（无路径分隔符、控制字符、`.`、`..`）并经沙箱写路径解析返回 `{ dir, full }`。 */
export function resolveProbeOutputPath(file: string, field: string): { dir: string; full: string } {
    if (
        file === "" ||
        file === "." ||
        file === ".." ||
        file.includes("/") ||
        file.includes("\\") ||
        basename(file) !== file
    ) {
        throw kernelError(`${field} 必须是纯文件名: ${file}`, "INVALID_PARAM");
    }
    for (let i = 0; i < file.length; i += 1) {
        const code = file.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) {
            throw kernelError(`${field} 包含非法控制字符`, "INVALID_PARAM");
        }
    }
    const baseDir = process.env["NAPUKETTO_CFG_DIR"] ?? process.cwd();
    const dir = resolveSandboxWritePath(baseDir, `${field}目录`);
    const full = resolveSandboxWritePath(join(dir, file), field);
    if (!isPathWithin(resolve(dir), resolve(full))) {
        throw kernelError(`${field} 越出目标目录边界: ${full}`, "INVALID_PARAM");
    }
    return { dir, full };
}
