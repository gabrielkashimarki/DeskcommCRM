/**
 * Vídeo anexado no composer → o MP4 que o WhatsApp aceita.
 *
 * ─── O defeito, visto em produção (17/12/2026) ──────────────────────────────
 *
 * Vídeo escolhido da galeria do iPhone sobe como `video/quicktime` (.MOV), em
 * HEVC. O upload aceitava (`video/*`), guardava com extensão `.bin` (o
 * quicktime não está no mapa de extensões) e o canal oficial recusava:
 *
 *   (#500) failed to process file: invalid video format. Only MP4 files are
 *   accepted
 *
 * E não basta o container: o WhatsApp só toca MP4 com vídeo H.264 e áudio AAC.
 * Um MP4 em HEVC (o "Alta eficiência" da câmera do iPhone) é recusado do mesmo
 * jeito.
 *
 * ─── Por que no UPLOAD ──────────────────────────────────────────────────────
 *
 * Mesma razão da nota de voz (`voice-transcode.ts`): converter uma vez, ao
 * guardar, faz todo canal receber um arquivo válido e o reenvio não repetir o
 * trabalho. Falha devolve o original — o canal que converte sozinho (o que pede
 * `convert: true`) continua funcionando como sempre.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MAX_VIDEO_BYTES } from "@/lib/messaging/media/types";

export const VIDEO_MIME = "video/mp4";

/** Vídeo de celular de 1–2 min a 720p leva dezenas de segundos numa VPS pequena. */
const PRAZO_FFMPEG_MS = 180_000;
const PRAZO_FFPROBE_MS = 15_000;

/** Só contêineres de vídeo, só do arquivo local. Vai ANTES do `-i`. */
export const ENTRADA_DE_VIDEO = [
  "-protocol_whitelist",
  "file",
  "-format_whitelist",
  "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi",
] as const;

/**
 * Duas tentativas: 720p, e — se ainda passar dos 16 MB que o WhatsApp entrega —
 * 480p com bitrate menor. O `scale` só reduz (nunca amplia) e mantém par, que o
 * H.264 em yuv420p exige.
 */
export const PERFIS_DE_VIDEO = [
  { lado: 1280, maxrate: "1800k", bufsize: "3600k", audio: "128k" },
  { lado: 854, maxrate: "700k", bufsize: "1400k", audio: "64k" },
] as const;

export function argumentosDoPerfil(
  perfil: (typeof PERFIS_DE_VIDEO)[number],
  entrada: string,
  saida: string,
): string[] {
  const { lado } = perfil;
  return [
    ...ENTRADA_DE_VIDEO,
    "-i",
    entrada,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-vf",
    `scale='if(gt(iw,ih),min(${lado},iw),-2)':'if(gt(iw,ih),-2,min(${lado},ih))',format=yuv420p`,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-profile:v",
    "main",
    "-crf",
    "26",
    "-maxrate",
    perfil.maxrate,
    "-bufsize",
    perfil.bufsize,
    "-c:a",
    "aac",
    "-b:a",
    perfil.audio,
    "-ac",
    "2",
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    saida,
  ];
}

function baseDoMime(mime: string): string {
  return mime.split(";")[0]?.trim().toLowerCase() ?? "";
}

export function ehVideo(mime: string): boolean {
  return baseDoMime(mime).startsWith("video/");
}

/**
 * O arquivo já é o que o WhatsApp toca? Container mp4, vídeo h264 e áudio aac
 * (ou sem áudio). Os codecs vêm do ffprobe.
 */
export function jaEhCompativel(
  mime: string,
  codecs: { video: string | null; audio: string | null },
): boolean {
  if (baseDoMime(mime) !== VIDEO_MIME) return false;
  if (codecs.video !== "h264") return false;
  return codecs.audio === null || codecs.audio === "aac";
}

type Executor = (bin: "ffmpeg" | "ffprobe", args: string[], cwd: string) => Promise<string>;

/** Roda ffmpeg/ffprobe; devolve o stdout; rejeita se sair diferente de zero. */
const executarPadrao: Executor = (bin, args, cwd) =>
  new Promise<string>((resolve, reject) => {
    const base = bin === "ffmpeg" ? ["-nostdin", "-y", "-v", "error"] : ["-v", "error"];
    const proc = spawn(bin, [...base, ...args], { cwd });
    const prazo = setTimeout(
      () => proc.kill("SIGKILL"),
      bin === "ffmpeg" ? PRAZO_FFMPEG_MS : PRAZO_FFPROBE_MS,
    );
    let saida = "";
    let erro = "";
    proc.stdout?.on("data", (d: Buffer) => {
      saida = (saida + d.toString()).slice(-4000);
    });
    proc.stderr?.on("data", (d: Buffer) => {
      erro = (erro + d.toString()).slice(-500);
    });
    proc.on("error", (err) => {
      clearTimeout(prazo);
      reject(new Error(`${bin}_spawn_failed: ${err.message}`));
    });
    proc.on("close", (code) => {
      clearTimeout(prazo);
      if (code === 0) resolve(saida);
      else reject(new Error(`${bin}_exit_${code}: ${erro}`));
    });
  });

async function lerCodecs(
  executar: Executor,
  entrada: string,
  cwd: string,
): Promise<{ video: string | null; audio: string | null } | null> {
  try {
    const json = await executar(
      "ffprobe",
      [
        ...ENTRADA_DE_VIDEO,
        "-show_entries",
        "stream=codec_type,codec_name",
        "-of",
        "json",
        entrada,
      ],
      cwd,
    );
    const streams =
      (JSON.parse(json) as { streams?: { codec_type?: string; codec_name?: string }[] }).streams ??
      [];
    return {
      video: streams.find((s) => s.codec_type === "video")?.codec_name ?? null,
      audio: streams.find((s) => s.codec_type === "audio")?.codec_name ?? null,
    };
  } catch {
    return null;
  }
}

export interface TranscodificacaoDeVideo {
  buffer: Buffer;
  mime: string;
  /** `false` = devolvido intacto, porque não precisava (ou não deu). */
  convertido: boolean;
}

/**
 * Vídeo → MP4 H.264/AAC, até 16 MB quando possível. Falha devolve o original.
 */
export async function transcodificarVideo(
  input: { buffer: Buffer; mime: string },
  deps: { run?: Executor } = {},
): Promise<TranscodificacaoDeVideo> {
  const intacto = { buffer: input.buffer, mime: input.mime, convertido: false };
  if (!ehVideo(input.mime)) return intacto;

  const executar = deps.run ?? executarPadrao;
  const dir = await mkdtemp(join(tmpdir(), "video-"));
  try {
    const entrada = join(dir, "in.video");
    await writeFile(entrada, input.buffer);

    const codecs = await lerCodecs(executar, entrada, dir);
    if (codecs && jaEhCompativel(input.mime, codecs) && input.buffer.length <= MAX_VIDEO_BYTES) {
      return intacto;
    }

    let melhor: Buffer | null = null;
    for (const [i, perfil] of PERFIS_DE_VIDEO.entries()) {
      const saida = join(dir, `out-${i}.mp4`);
      try {
        await executar("ffmpeg", argumentosDoPerfil(perfil, entrada, saida), dir);
      } catch {
        continue;
      }
      const buffer = await readFile(saida);
      if (buffer.length === 0) continue;
      if (!melhor || buffer.length < melhor.length) melhor = buffer;
      if (buffer.length <= MAX_VIDEO_BYTES) break;
    }
    if (!melhor) return intacto;
    return { buffer: melhor, mime: VIDEO_MIME, convertido: true };
  } catch {
    return intacto;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
