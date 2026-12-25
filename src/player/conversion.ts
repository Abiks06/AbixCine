import { canDecodeHevc, noteHevcFailed } from "../lib/hevcSupport";
import { START_CAP_MS } from "../lib/playbackWatch";
import {
  canConvertOnline,
  convertFurther,
  levelFor,
  mayNeedConversion,
  neverShows,
  nextRemoteToken,
  probeRemote,
  remoteCovers,
  startRemote,
  stopRemote,
  wasCutShort,
  type ConvertLevel,
  type RemoteProbe,
} from "../lib/remoteMedia";
import { playbackUrl } from "../sources/native";
import { candKey, type StreamCandidate } from "../sources/types";
import type { Attach } from "./attach";
import type { PlayerController } from "./controller";

/** Several quick presses are one jump. */
const SEEK_SETTLE_MS = 350;

/**
 * Online files the WebView can't play as they are (an MKV, HEVC, another audio track) go through a
 * converter on this PC. Only a window around the viewer exists then, so a far jump converts from there.
 */
export class Conversion {
  /** The converter running for the stream that is open, 0 when there is none. */
  private token = 0;
  /** How far the current file had to be converted, and what is in it. */
  private file: { key: string; level: ConvertLevel; probe: RemoteProbe | null } = { key: "", level: 0, probe: null };
  private jump = 0;
  private jumpTimer: ReturnType<typeof setTimeout> | undefined;
  /** Where a conversion last ended early: twice at the same spot is the real end. */
  private cutAt = -1;

  constructor(private pc: PlayerController) {}

  private stop() {
    clearTimeout(this.jumpTimer);
    this.jump += 1;
    stopRemote(this.token);
    this.token = 0;
  }

  private known(key: string) {
    return this.file.key === key ? this.file : { key, level: 0 as ConvertLevel, probe: null };
  }

  /** The file didn't play the way it was opened: convert it (further) before giving up on its server. */
  instead(): boolean {
    const c = this.pc.snap.source;
    if (!canConvertOnline(c)) return false;
    const last = this.known(candKey(c));
    const level = convertFurther(last.level, last.probe?.videoCodec);
    if (level == null) return false;
    // Repacked properly and still no picture: it is the decoder, so the next HEVC file isn't tried that way.
    if (last.level === 1 && level === 2) noteHevcFailed(c.probe?.quality ?? c.quality);
    this.file = { ...last, level };
    this.pc.reopen();
    return true;
  }

  /** Jump inside a converted stream. False: this one isn't converted, seek as usual. */
  seek(at: number): boolean {
    const { pc, token } = this;
    const v = pc.video.current;
    if (!token || !v) return false;
    clearTimeout(this.jumpTimer);
    const mine = (this.jump += 1);
    const rel = at - pc.snap.mediaOffset;
    const land = () => {
      pc.pendingSeek = null;
      v.currentTime = rel;
      pc.playhead.set(at);
    };
    for (let i = 0; i < v.buffered.length; i++) {
      if (rel >= v.buffered.start(i) && rel < v.buffered.end(i) - 0.25) {
        land();
        return true;
      }
    }
    pc.pendingSeek = at;
    pc.playhead.set(at);
    this.jumpTimer = setTimeout(() => {
      void remoteCovers(token, rel).then((covered) => {
        if (mine !== this.jump || token !== this.token) return;
        if (covered && !pc.snap.preparing) land();
        else pc.reopen(at);
      });
    }, SEEK_SETTLE_MS);
    return true;
  }

  /** The converted stream ended. True when that wasn't the film's end and it is being picked up again. */
  resumeCut(): boolean {
    const { pc } = this;
    const v = pc.video.current;
    if (!this.token || !v) return false;
    const at = pc.snap.mediaOffset + v.currentTime;
    if (!wasCutShort(at, pc.knownDuration)) return false;
    if (this.cutAt >= 0 && Math.abs(at - this.cutAt) < 30) {
      // Near the end the stated length was simply wrong. Anywhere else the server stopped there, and
      // the film mustn't count as watched.
      if (pc.knownDuration - at < 120 || at > pc.knownDuration * 0.9) return false;
      pc.failover("stream was cut short");
      return true;
    }
    this.cutAt = at;
    // It ended by itself, which looks like a pause.
    pc.reopen(at, { paused: false });
    return true;
  }

  /** Opens an online file: as it is, or converted when that didn't work before or surely won't. */
  open(a: Attach, target: StreamCandidate) {
    const { pc } = this;
    const key = candKey(target);
    const known = this.known(key);
    if (known !== this.file) this.cutAt = -1;
    this.file = known;
    const direct = () => a.loadPlain(playbackUrl(target.url));
    if (!canConvertOnline(target) || (known.level === 0 && !mayNeedConversion(target))) return direct();

    const token = nextRemoteToken();
    this.token = token;
    a.onClose(() => this.stop());
    pc.setPreparing("local");
    if (a.sameStream && known.probe) {
      // A jump or an audio change: the clock stays where the viewer put it.
      pc.setKnownDuration(pc.durationBefore);
      pc.playhead.set(pc.resumeAt);
      pc.pendingSeek = pc.resumeAt;
    }
    const tooLong = setTimeout(() => {
      if (this.token === token) a.fail("took too long to convert");
    }, START_CAP_MS);
    a.onClose(() => clearTimeout(tooLong));
    void this.convert(a, target, token, known.level, known.probe, direct)
      .catch((error: unknown) => {
        if (!a.isCurrent()) return;
        pc.setPreparing(null);
        a.fail("couldn't convert this stream", error instanceof Error ? error.message : String(error));
      })
      .finally(() => clearTimeout(tooLong));
  }

  private async convert(a: Attach, target: StreamCandidate, token: number, atLeast: ConvertLevel, before: RemoteProbe | null, direct: () => void) {
    const { pc } = this;
    const probe = before ?? (await probeRemote(target, token).catch(() => null));
    if (!a.isCurrent()) return;
    const byDefault = Math.max(0, probe?.audio.findIndex((t) => t.isDefault) ?? 0);
    const audioIndex = pc.audio.fileTrack ?? pc.audio.preferred(probe?.audio ?? []) ?? byDefault;
    const level = levelFor(probe, canDecodeHevc(target.probe?.quality ?? target.quality), audioIndex !== byDefault, atLeast);
    this.file = { key: candKey(target), level, probe };
    if (neverShows(probe?.videoCodec)) return a.fail("video format not supported");
    if (level === 0) {
      this.stop();
      pc.setPreparing(null);
      direct();
      if (probe) pc.audio.offerFile(probe.audio, byDefault);
      return;
    }
    const stream = await startRemote(target, token, {
      startAt: pc.resumeAt > 4 ? pc.resumeAt : 0,
      audioIndex: probe && probe.audio.length > 1 ? audioIndex : null,
      transcodeHevc: level === 2,
    });
    if (!a.isCurrent()) return;
    pc.setPreparing(null);
    pc.store.set({ mediaOffset: stream.startOffsetSec });
    if (probe) pc.audio.offerFile(probe.audio, audioIndex);
    await a.openHls(stream.url, target, {
      startPosition: Math.max(0, pc.resumeAt - stream.startOffsetSec),
      isLocal: true,
      knownDurationSec: probe?.durationSec ?? undefined,
    });
  }
}
