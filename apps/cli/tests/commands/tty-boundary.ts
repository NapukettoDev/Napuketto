import process from "node:process";

// 子进程 stdout 仍接到父进程，覆盖终端分支时只替换终端探测结果。
Object.defineProperties(process.stdout, {
    isTTY: { value: true },
    columns: { value: Number(process.env["CLI_TEST_COLUMNS"] ?? 80) },
});
