import { useApp } from "../hooks/useApp";
import { PageHead, State } from "../components/ui";

export default function Devices() {
  const { devices, activeDeviceId, setActiveDeviceId } = useApp();

  return (
    <>
      <PageHead
        title="Perangkat"
        sub="Alat yang terhubung ke akunmu. Pilih salah satu untuk memantau atau mengontrol alat."
      />
      <section className="card">
        {devices?.length === 0 && (
          <p className="text-sm text-smoke">Belum ada alat.</p>
        )}
        {devices?.map((d, i) => {
          const isActive = d.id === activeDeviceId;
          const isSimulator = d.id === "shoe-dryer-sim-01";
          const typeLabel = isSimulator ? "Simulator Virtual" : "Perangkat Fisik";

          return (
            <div
              key={d.id}
              className={`flex flex-col sm:flex-row sm:items-center justify-between gap-4 py-4 ${
                i > 0 ? "border-t border-ash" : "pt-0"
              } ${i === devices.length - 1 ? "pb-0" : ""}`}
            >
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2.5">
                  <span className="font-medium text-white">{d.nama}</span>
                  <span
                    className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium border ${
                      isSimulator
                        ? "bg-indigo-950/70 text-indigo-300 border-indigo-700/50"
                        : "bg-emerald-950/70 text-emerald-300 border-emerald-700/50"
                    }`}
                  >
                    {typeLabel}
                  </span>
                  {isActive && (
                    <span className="inline-flex items-center rounded-full bg-graphite px-2 py-0.5 text-[11px] font-medium text-cloud shadow-hair">
                      Aktif
                    </span>
                  )}
                </div>
                <div className="font-mono text-xs text-smoke">{d.id}</div>
              </div>

              <div className="flex items-center gap-3 self-end sm:self-center">
                <State tone={d.online ? "live" : "off"}>
                  {d.online ? "Online" : "Offline"}
                </State>
                <button
                  type="button"
                  onClick={() => setActiveDeviceId(d.id)}
                  disabled={isActive}
                  className={`btn text-xs px-3 py-1.5 ${
                    isActive
                      ? "btn-ghost opacity-60 cursor-default"
                      : "btn-ghost border border-ash hover:border-slate text-white"
                  }`}
                >
                  {isActive ? "Sedang Aktif" : "Pilih Perangkat"}
                </button>
              </div>
            </div>
          );
        })}
      </section>
    </>
  );
}
