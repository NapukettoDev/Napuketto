import { spawnSync } from "node:child_process";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { type AudioFormat, encodePcmToSilk, transcodeAudio } from "../src/index.js";
import { cleanupTempDir, makePcm, makeTempDir, makeWav } from "./test-support.js";

const encoders =
    spawnSync("ffmpeg", ["-hide_banner", "-encoders"], {
        encoding: "utf8",
        windowsHide: true,
    }).stdout ?? "";
const canProbe =
    spawnSync("ffprobe", ["-version"], { stdio: "ignore", windowsHide: true }).status === 0;

const cases = [
    ["amr", "libopencore_amrnb", "amr_nb"],
    ["flac", "flac", "flac"],
    ["m4a", "aac", "aac"],
    ["ogg", "libvorbis", "vorbis"],
    ["spx", "libspeex", "speex"],
    ["wma", "wmav2", "wmav2"],
] as const satisfies readonly [AudioFormat, string, string][];

for (const [format, encoder, codec] of cases) {
    it.skipIf(!canProbe || !encoders.split(/\s+/).includes(encoder))(
        `SILK 转 ${format} 产出真实的 ${codec} 语音流并清理中间文件`,
        async () => {
            const dir = makeTempDir("napuketto-audio-transcode-");
            try {
                const wav = join(dir, "source.wav");
                const dest = join(dir, `output.${format}`);
                await writeFile(wav, makeWav({ channels: 1, rate: 24000 }, makePcm(0.2, 24000)));
                const silk = await encodePcmToSilk(wav);
                await transcodeAudio(silk, dest, format);
                const probe = spawnSync(
                    "ffprobe",
                    ["-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", dest],
                    { encoding: "utf8", windowsHide: true },
                );
                expect(probe.status, probe.stderr).toBe(0);
                expect(probe.stdout.trim()).toBe(codec);
                expect((await readdir(dir)).sort()).toEqual([
                    `output.${format}`,
                    "source.silk",
                    "source.wav",
                ]);
            } finally {
                cleanupTempDir(dir);
            }
        },
    );
}
