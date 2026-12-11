import process from "node:process";
import { ensureQqFiles } from "@napuketto/loader";

export async function cmdQqUpdate(dataRoot: string): Promise<void> {
    const result = await ensureQqFiles({
        dataRoot,
        update: true,
        onStage: (message) => process.stdout.write(`${message}\n`),
    });
    process.stdout.write(
        `已准备 QQ ${result.version}：${result.wrapperPath}\n使用 napuketto doctor 检查启动时选中的路径。\n`,
    );
}
