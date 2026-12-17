import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * Vídeo da galeria do iPhone (.MOV/HEVC) → MP4 H.264/AAC.
 *
 * O canal oficial recusava com "(#500) failed to process file: invalid video
 * format. Only MP4 files are accepted" (17/12/2026). Estes casos prendem: o
 * .MOV é convertido, o MP4 já compatível passa intacto, e falha devolve o
 * original em vez de derrubar o upload.
 */
import { extFromMime } from "@/lib/messaging/media/types";
import {
  jaEhCompativel,
  transcodificarVideo,
  VIDEO_MIME,
} from "@/lib/messaging/media/video-transcode";

const temFfmpeg =
  spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

function codecs(buffer: Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  try {
    const arquivo = join(dir, "x.mp4");
    writeFileSync(arquivo, buffer);
    return execFileSync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_name",
      "-of",
      "csv=p=0",
      arquivo,
    ])
      .toString()
      .trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function gerar(args: string[]): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "gerar-"));
  try {
    const saida = join(dir, args.at(-1)!);
    execFileSync("ffmpeg", ["-v", "error", "-y", ...args.slice(0, -1), saida]);
    return readFileSync(saida);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const FONTE = [
  "-f",
  "lavfi",
  "-i",
  "testsrc=size=1920x1080:rate=30:duration=2",
  "-f",
  "lavfi",
  "-i",
  "sine=duration=2",
];

describe("quando o arquivo já serve", () => {
  it("mp4 h264+aac é compatível", () => {
    expect(jaEhCompativel("video/mp4", { video: "h264", audio: "aac" })).toBe(true);
    expect(jaEhCompativel("video/mp4", { video: "h264", audio: null })).toBe(true);
  });
  it("mov, ou mp4 em hevc, não é", () => {
    expect(jaEhCompativel("video/quicktime", { video: "h264", audio: "aac" })).toBe(false);
    expect(jaEhCompativel("video/mp4", { video: "hevc", audio: "aac" })).toBe(false);
  });
  it("quicktime ganha extensão .mov em vez de .bin", () => {
    expect(extFromMime("video/quicktime")).toBe("mov");
  });
});

describe("falha devolve o original", () => {
  it("ffmpeg que quebra não derruba o upload", async () => {
    const original = { buffer: Buffer.from("mov"), mime: "video/quicktime" };
    const r = await transcodificarVideo(original, {
      run: async () => {
        throw new Error("quebrou");
      },
    });
    expect(r).toEqual({ ...original, convertido: false });
  });
  it("não-vídeo nem é tocado", async () => {
    const original = { buffer: Buffer.from("pdf"), mime: "application/pdf" };
    expect((await transcodificarVideo(original)).convertido).toBe(false);
  });
});

describe.skipIf(!temFfmpeg)("com ffmpeg de verdade", () => {
  it("MOV em HEVC do iPhone vira MP4 h264+aac de até 720p", async () => {
    const mov = gerar([...FONTE, "-c:v", "libx265", "-tag:v", "hvc1", "-c:a", "aac", "in.mov"]);
    const r = await transcodificarVideo({ buffer: mov, mime: "video/quicktime" });
    expect(r.convertido).toBe(true);
    expect(r.mime).toBe(VIDEO_MIME);
    expect(codecs(r.buffer).split("\n").sort()).toEqual(["aac", "h264"]);
  }, 120_000);

  it("MP4 h264+aac passa intacto", async () => {
    const mp4 = gerar([
      ...FONTE,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "in.mp4",
    ]);
    const r = await transcodificarVideo({ buffer: mp4, mime: "video/mp4" });
    expect(r.convertido).toBe(false);
    expect(r.buffer).toBe(mp4);
  }, 60_000);
});
