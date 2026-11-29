import process from "node:process";

// Clack 仍从子进程 stdin 读取真实按键，测试仅提供管道缺少的终端属性。
Object.defineProperties(process.stdin, {
    isTTY: { value: true },
    setRawMode: { value: () => process.stdin },
});
