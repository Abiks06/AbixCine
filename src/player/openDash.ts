import type shaka from "shaka-player";
import { candKey } from "../components/player/shared";
import { DashCueCollector } from "../lib/dashCues";
import { getSettings } from "../lib/settings";
import { levelForHeight } from "../lib/showQuality";
import { isUrlTokenExpired, reportGatewayFailure, streamGatewayActive, unwrapProxyUrl } from "../sources/native";
import type { StreamCandidate } from "../sources/types";
import type { Attach } from "./attach";
import { HD_START_PATIENCE_MS } from "./openHls";

/** Just under 1280x536, the smallest frame that counts as 720p (a wide film). */
const HD_MIN_PIXELS = 680_000;

/** Shaka streams several sizes under one height: the best of them. */
export const bestVariant = (player: shaka.Player, height: number | undefined) =>
  player
    .getVariantTracks()
    .filter((t) => t.height === height)
    .sort((a, b) => b.bandwidth - a.bandwidth)[0];

/** Plays a DASH stream with Shaka. `rawUrl` is the address before the loopback gateway. */
export function openDash(a: Attach, lib: typeof shaka, streamUrl: string, target: StreamCandidate, rawUrl: string) {
  const { pc, video: v } = a;
  a.plain = false;
  v.crossOrigin = "anonymous";
  lib.polyfill?.installAll?.();
  if (!lib.Player.isBrowserSupported()) return a.fail("DASH playback is not supported in this browser");
  const player = new lib.Player();
  a.shaka = player;
  const isLive = () => a.isCurrent() && a.shaka === player;
  const collector = new DashCueCollector((cues) => {
    if (isLive() && a.dashSubId) pc.text.arrived(a.dashSubId, cues);
  });
  a.dashCues = collector;
  a.dashSubId = null;
  player.configure({
    streaming: { bufferingGoal: 60, rebufferingGoal: 2, bufferBehind: 30 },
    // A soft limit: a stream with nothing this big still plays.
    abr: {
      enabled: true,
      restrictions: { minPixels: HD_MIN_PIXELS },
      // The browser's own estimate stops at 10 Mbit/s, below any 4K stream.
      ...(getSettings().preferredQuality >= 2160 ? { useNetworkInformation: false, defaultBandwidthEstimate: 25_000_000 } : {}),
    },
    // Shaka parses the DASH text tracks; our renderer draws them (styling, dual subs, timing).
    textDisplayFactory: () => collector as unknown as shaka.extern.TextDisplayer,
  });

  const activeLevel = () => {
    const height = player.getVariantTracks().find((t) => t.active)?.height;
    return height ? a.dashHeights.indexOf(height) : -1;
  };
  const listTracks = () => {
    if (!isLive()) return;
    a.dashHeights = [...new Set(player.getVariantTracks().map((t) => t.height ?? 0).filter((h) => h > 0))].sort((x, y) => x - y);
    const audio = player.getAudioTracks();
    const playing = audio.findIndex((t) => t.active);
    pc.store.set({
      levels: a.dashHeights.map((height) => ({ height })),
      activeLevel: activeLevel(),
      audioTracks: audio.map((t, i) => ({ id: i, label: t.label || t.language || `Track ${i + 1}`, lang: t.language || "und" })),
      ...(playing >= 0 ? { audioTrack: playing } : {}),
      streamSubs: player.getTextTracks().map((t, i) => ({
        id: `dash-${t.id}`,
        label: t.label || t.language || `Track ${i + 1}`,
        lang: t.language || "und",
        origin: "dash" as const,
        isDefault: Boolean(t.primary),
        isForced: Boolean(t.forced),
        dashTrackId: t.id,
      })),
    });
  };

  const allowSd = () => {
    if (isLive()) player.configure("abr.restrictions.minPixels", 0);
  };
  setTimeout(() => {
    if (!pc.started) allowSd();
  }, HD_START_PATIENCE_MS);
  player.addEventListener("buffering", (e) => {
    if ((e as unknown as { buffering?: boolean }).buffering && pc.started && !v.seeking) allowSd();
  });
  player.addEventListener("trackschanged", () => {
    if (!isLive()) return;
    listTracks();
    pc.audio.pick(a);
  });
  player.addEventListener("adaptation", () => {
    if (isLive()) pc.store.set({ activeLevel: activeLevel() });
  });

  let dead = false;
  const onError = (raw: unknown, fromEvent: boolean) => {
    if (!isLive() || dead) return;
    const err = raw as Partial<shaka.util.Error> | undefined;
    const { Code, Severity } = lib.util.Error;
    if (err?.code === Code.LOAD_INTERRUPTED) return;
    if (fromEvent && err?.severity !== Severity.CRITICAL) return;
    dead = true;

    const data = Array.isArray(err?.data) ? (err.data as unknown[]) : [];
    const httpCode = err?.code === Code.BAD_HTTP_STATUS && typeof data[1] === "number" ? data[1] : undefined;
    const expired =
      httpCode === 401 || httpCode === 403 || httpCode === 410 || isUrlTokenExpired(target.url) || (typeof data[0] === "string" && isUrlTokenExpired(data[0]));
    const targetId = candKey(target);

    // The loopback gateway failed: use the app's own proxy instead, once.
    if (streamGatewayActive() && !httpCode && pc.gatewayFailedFor !== targetId && unwrapProxyUrl(rawUrl).proxied) {
      pc.gatewayFailedFor = targetId;
      void reportGatewayFailure();
      a.beginAgain();
      a.dropShaka();
      void pc.shakaGone?.then(() => {
        if (!a.isCurrent()) return;
        openDash(a, lib, rawUrl, target, rawUrl);
        pc.watchdog.restart();
      });
      return;
    }
    if (expired && target.pageUrl && !a.refreshedLately(target)) {
      return a.renewMidStream(target, `DASH error ${err?.code ?? "unknown"}`, httpCode, () => a.dropShaka());
    }
    a.fail(httpCode ? `DASH error ${err?.code ?? "network"} (${httpCode})` : `DASH error ${err?.code ?? "playback"}`);
  };
  player.addEventListener("error", (e) => onError((e as Event & { detail?: unknown }).detail, true));

  void (async () => {
    try {
      await player.attach(v);
      if (!isLive()) return;
      await player.load(streamUrl);
      if (!isLive()) return;
      pc.store.set({ manifestReady: true });
      listTracks();
      const pinned = levelForHeight(a.dashHeights.map((height) => ({ height })), pc.pinnedHeight);
      const track = pinned >= 0 ? bestVariant(player, a.dashHeights[pinned]) : undefined;
      if (track) {
        player.configure("abr.enabled", false);
        player.selectVariantTrack(track, true);
        pc.store.set({ level: pinned });
      }
      a.seekAndPlay();
    } catch (err: unknown) {
      onError(err, false);
    }
  })();
}
