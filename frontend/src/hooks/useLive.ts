import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../services/api";
import { DEMO } from "../services/demo";
import { useAuth } from "./useAuth";
import type { Ev, Live, Pt } from "../types";

interface LogRow { waktu: string; suhu_ruang: number; kelembapan: number }

const mergePts = (a: Pt[], b: Pt[]) => {
  const m = new Map<number, Pt>();
  [...a, ...b].forEach((p) => m.set(p.t, p));
  return [...m.values()].sort((x, y) => x.t - y.t);
};

/** Data realtime satu perangkat: snapshot, aktivitas, dan titik grafik sesi berjalan. */
export function useLive(deviceId?: string) {
  const { token } = useAuth();
  const [live, setLive] = useState<Live | null>(null);
  const [events, setEvents] = useState<Ev[]>([]);
  const [points, setPoints] = useState<Pt[]>([]);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [noData, setNoData] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sesiId = useRef<string | number | null>(null);
  const lastAdded = useRef<number | null>(null);
  const applyRef = useRef<(l: Live) => void>(() => {});
  const hasEverReceivedLive = useRef(false);

  useEffect(() => {
    // Segera bersihkan state perangkat lama saat deviceId berubah atau unmount
    setLive(null);
    setEvents([]);
    setPoints([]);
    setConnected(false);
    setLoading(true);
    setNoData(false);
    setError(null);
    sesiId.current = null;
    lastAdded.current = null;
    hasEverReceivedLive.current = false;

    if (!deviceId || !token) {
      setLoading(false);
      return;
    }
    let alive = true;
    let isFetching = false;

    const apply = (l: Live) => {
      if (!alive || l.id !== deviceId) return;
      hasEverReceivedLive.current = true;
      setLive(l);
      setNoData(false);
      setError(null);
      const sid = l.sesi?.id ?? null;
      if (sid !== sesiId.current) {
        sesiId.current = sid;
        lastAdded.current = null;
        setPoints([]);
        if (sid) {
          api<LogRow[]>(`/api/devices/${deviceId}/sessions/${sid}/log`).then((rows) => {
            if (!alive || sesiId.current !== sid) return;
            setPoints((prev) => mergePts(rows.map((r) => ({ t: Date.parse(r.waktu), suhu: r.suhu_ruang, hum: r.kelembapan })), prev));
          }).catch(() => {});
        }
      }
      if (sid && l.online && l.lastSeen && l.suhu != null && l.kelembapan != null && l.lastSeen !== lastAdded.current) {
        lastAdded.current = l.lastSeen;
        const p = { t: l.lastSeen, suhu: l.suhu, hum: l.kelembapan };
        setPoints((prev) => mergePts(prev, [p]));
      }
    };

    applyRef.current = apply;

    const loadEvents = () => {
      api<{ waktu: string; jenis: string; teks: string }[]>(`/api/devices/${deviceId}/events`)
        .then((r) => alive && setEvents(r.map((e) => ({ ...e, waktu: Date.parse(e.waktu) }))))
        .catch(() => {});
    };

    const fetchLive = async () => {
      if (isFetching || !alive) return;
      isFetching = true;
      try {
        const data = await api<Live>(`/api/devices/${deviceId}/live`);
        if (!alive || data.id !== deviceId) return;
        apply(data);
        setConnected(true);
        setNoData(false);
        setError(null);
      } catch (err: unknown) {
        if (!alive) return;
        setConnected(false);
        const status = err instanceof ApiError ? err.status : (err as { status?: number })?.status;
        const msg = err instanceof Error ? err.message : "Gagal memuat status alat";

        // Bedakan kasus: belum pernah terima data vs polling gagal setelah pernah terima data
        if (!hasEverReceivedLive.current) {
          if (status === 404) {
            setNoData(true);
            setError(null);
          } else {
            setNoData(false);
            setError(msg);
          }
        } else {
          // Pertahankan snapshot live terakhir jika pernah diterima sebelumnya
          if (status !== 404) {
            setError(msg);
          }
        }
      } finally {
        if (alive) {
          setLoading(false);
        }
        isFetching = false;
      }
    };

    // Eksekusi pemuatan awal
    fetchLive();
    loadEvents();

    if (DEMO) {
      const demoInterval = setInterval(() => {
        api<Live>(`/api/devices/${deviceId}/live`).then(apply).catch(() => {});
        loadEvents();
      }, 5000);
      return () => {
        alive = false;
        clearInterval(demoInterval);
      };
    }

    // Polling berkala 5000 ms untuk mode non-demo
    const pollInterval = setInterval(() => {
      fetchLive();
      loadEvents();
    }, 5000);

    return () => {
      alive = false;
      clearInterval(pollInterval);
    };
  }, [deviceId, token]);

  /** Pakai snapshot dari respons perintah jika diperlukan */
  const push = (l: Live) => applyRef.current(l);
  return {
    live,
    events,
    points,
    connected: DEMO || connected,
    loading,
    noData,
    error,
    push,
  };
}
export type LiveState = ReturnType<typeof useLive>;
