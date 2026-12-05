import { useEffect, useMemo, useRef, useState } from 'react';
import { LogoLockup } from '@/components/Logo';
import { LiveChart, type ChartPoint } from '@/components/LiveChart';
import { Blockwall } from '@/components/Blockwall';
import { useAuth } from '@/lib/auth';
import { supabase } from '@/lib/supabase';
import type { DashboardView, LogPacket, Page } from '@/lib/types';
import {
  Activity, BarChart3, Terminal, Zap, Gauge, Wind, DollarSign, Power, Copy, Check, Cpu, Server, AlertTriangle,
  ShieldCheck, CheckCircle2, CircleAlert, Database, RefreshCw,
} from 'lucide-react';

const MAX_POINTS = 30;



export function Dashboard({ onNavigate }: { onNavigate: (p: Page) => void }) {
  const { session, isTrialExpired, role } = useAuth();
  const isAdmin = role === 'admin';
  const [view, setView] = useState<DashboardView>('live');

  // Once role resolves from the async session restore, snap admins to the master view.
  useEffect(() => {
    if (isAdmin) setView('master');
  }, [isAdmin]);
  const [aiActive, setAiActive] = useState(false);

  // base simulated metrics
  const [gpuTemp, setGpuTemp] = useState(64);
  const [power, setPower] = useState(450);
  const [fan, setFan] = useState(4200);

  // history
  const [tempHist, setTempHist] = useState<ChartPoint[]>([]);
  const [powerHist, setPowerHist] = useState<ChartPoint[]>([]);
  const [fanHist, setFanHist] = useState<ChartPoint[]>([]);
  const [logs, setLogs] = useState<LogPacket[]>([]);
  const [savings, setSavings] = useState(0);
  const [copyState, setCopyState] = useState(false);
  const [copyLoading, setCopyLoading] = useState(false);
  const [agentNodeId, setAgentNodeId] = useState('Devesh-HP-Omen-Hybrid-Node');
  const [agentToken, setAgentToken] = useState('');
  const [tokenLoading, setTokenLoading] = useState(false);
  const [tokenError, setTokenError] = useState('');

  const tick = useRef(0);
  const savingsRef = useRef(0);

  useEffect(() => {
    const id = setInterval(() => {
      tick.current += 1;
      const t = tick.current;
      const label = `t${t}`;

      const targetPower = aiActive ? 335 + Math.sin(t / 3) * 6 : 450 + Math.sin(t / 3) * 12 + (Math.random() - 0.5) * 6;
      const targetTemp = aiActive ? 52 + Math.sin(t / 4) * 2 : 64 + Math.sin(t / 4) * 3 + (Math.random() - 0.5) * 2;
      const targetFan = aiActive ? 3600 + Math.sin(t / 5) * 120 : 4200 + Math.sin(t / 5) * 180 + (Math.random() - 0.5) * 80;

      setPower((p) => +(p + (targetPower - p) * 0.55).toFixed(1));
      setGpuTemp((tp) => +(tp + (targetTemp - tp) * 0.5).toFixed(1));
      setFan((f) => +(f + (targetFan - f) * 0.5).toFixed(0));

      setPowerHist((h) => [...h.slice(-MAX_POINTS + 1), { label, value: targetPower }]);
      setTempHist((h) => [...h.slice(-MAX_POINTS + 1), { label, value: targetTemp }]);
      setFanHist((h) => [...h.slice(-MAX_POINTS + 1), { label, value: targetFan }]);

      const packet: LogPacket = {
        t: new Date().toLocaleTimeString('en-US', { hour12: false }),
        status: targetPower > 430 ? 'warn' : 'success',
        gpu_temp: +targetTemp.toFixed(2),
        power_usage: +targetPower.toFixed(2),
        fan_speed: +targetFan.toFixed(1),
      };
      setLogs((l) => [packet, ...l].slice(0, 40));

      if (aiActive) {
        // savings accrue at ~$0.18/kW saved per 5s tick, scaled
        const savedKw = 450 - targetPower;
        savingsRef.current += savedKw * 0.18 * 8;
        setSavings(Math.floor(savingsRef.current));
      }
    }, 1000);

    return () => clearInterval(id);
  }, [aiActive]);

  function toggleAi() {
    setAiActive((v) => !v);
    if (!aiActive) savingsRef.current = 0;
    setSavings(0);
  }

  async function getConfiguredAgentScript() {
    const response = await fetch('/ecovolt_agent.py', { cache: 'no-store' });
    if (!response.ok) throw new Error('Unable to load the Python agent file.');
    const source = await response.text();
    const requiredMarkers = [
      'ECOVOLT_ENDPOINT = os.environ.get("ECOVOLT_ENDPOINT", "https://ecovoltofficial.in/api/telemetry")',
      'ECOVOLT_NODE_ID = ""',
    ];
    const missingMarkers = requiredMarkers.filter((marker) => !source.includes(marker));
    if (missingMarkers.length > 0) {
      throw new Error(
        'The published telemetry agent template is outdated. Refresh this Preview deployment before downloading again.'
      );
    }

    // Hardware agents always use the public production custom domain.
    // Never embed a protected Preview deployment URL in a customer agent.
    return source.replace(
      'ECOVOLT_NODE_ID = ""',
      `ECOVOLT_NODE_ID = ${JSON.stringify(agentNodeId.trim())}`
    );
  }

  async function copyScript() {
    if (copyLoading) return;
    setCopyLoading(true);
    setCopyState(false);
    setTokenError('');
    try {
      const script = await getConfiguredAgentScript();
      await navigator.clipboard.writeText(script);
      setCopyState(true);
      window.setTimeout(() => setCopyState(false), 1800);
    } catch (error) {
      setTokenError(error instanceof Error ? error.message : 'Unable to copy agent script.');
    } finally {
      setCopyLoading(false);
    }
  }

  async function downloadScript(): Promise<string | null> {
    try {
      const script = await getConfiguredAgentScript();
      const safeNodeId = agentNodeId.trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'device';
      const timestamp = Date.now().toString(36);
      const fileName = `ecovolt_agent_${safeNodeId}_${timestamp}.py`;
      const blob = new Blob([script], { type: 'text/x-python;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      return fileName;
    } catch (error) {
      setTokenError(error instanceof Error ? error.message : 'Unable to download agent script.');
      return null;
    }
  }

  async function generateAgentToken() {
    setTokenLoading(true);
    setTokenError('');
    setAgentToken('');
    try {
      const { data: authData } = await supabase.auth.getSession();
      const accessToken = authData.session?.access_token;
      if (!accessToken) throw new Error('Please sign in again before generating an agent token.');

      const response = await fetch('/api/agent-credentials', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ node_id: agentNodeId.trim() }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Unable to generate agent token.');
      setAgentToken(result.agent_token);
    } catch (error) {
      setTokenError(error instanceof Error ? error.message : 'Unable to generate agent token.');
    } finally {
      setTokenLoading(false);
    }
  }

  return (
    <div className="mx-auto flex min-h-[calc(100vh-4rem)] max-w-[1500px] gap-0 px-3 sm:px-5">
      {/* Sidebar */}
      <aside className="sticky top-16 hidden h-[calc(100vh-4rem)] w-60 shrink-0 flex-col border-r border-ink-700/60 py-6 md:flex">
        <div className="px-4">
          <LogoLockup size={26} textClass="text-sm" />
        </div>
        <div className="divider my-4" />
        <nav className="flex-1 space-y-1 px-3">
          {isAdmin && (
            <NavItem id="master" current={view} onClick={setView} icon={<ShieldCheck size={16} />} label="Global Master Panel" />
          )}
          <>
            <NavItem id="live" current={view} onClick={setView} icon={<Activity size={16} />} label="My Customer Workspace" />
            <NavItem id="analytics" current={view} onClick={setView} icon={<BarChart3 size={16} />} label="Energy & Performance Analytics" />
            <NavItem id="api" current={view} onClick={setView} icon={<Terminal size={16} />} label="API & Script Hub" />
          </>
        </nav>
        <div className="px-3">
          <div className="divider mb-4" />
          <div className="card-surface rounded-lg p-3">
            <div className="flex items-center gap-2 text-xs text-ink-300">
              {isAdmin ? <ShieldCheck size={13} className="text-volt-500" /> : <Server size={13} className="text-volt-500" />}
              {isAdmin ? 'Admin access' : 'Cluster'}
            </div>
            {isAdmin ? (
              <>
                <p className="mt-1 text-sm font-semibold text-ink-100">Super-Admin Console</p>
                <p className="mt-1 text-xs text-volt-400">all tenant data</p>
              </>
            ) : (
              <>
                <p className="mt-1 text-sm font-semibold text-ink-100">Customer workspace</p>
                <p className="mt-1 text-xs text-ink-400">Hardware not yet connected</p>
              </>
            )}
          </div>
        </div>
      </aside>

      {/* Main */}
      <main className="flex-1 py-6 md:pl-6">
        {/* Admins can switch workspace without changing identity or role. */}
        {isAdmin && (
          <div className="mb-5 flex flex-wrap items-center gap-2 rounded-xl border border-ink-700/60 bg-ink-900/40 p-3">
            <span className="mr-2 text-xs font-semibold uppercase tracking-wider text-ink-400">Account mode</span>
            <button type="button" onClick={() => setView('master')} aria-pressed={view === 'master'} className={`rounded-lg px-4 py-2 text-sm font-semibold ${view === 'master' ? 'btn-volt' : 'btn-ghost'}`}>
              <ShieldCheck size={15} className="mr-2 inline" /> Admin Console
            </button>
            <button type="button" onClick={() => setView('live')} aria-pressed={view !== 'master'} className={`rounded-lg px-4 py-2 text-sm font-semibold ${view !== 'master' ? 'btn-volt' : 'btn-ghost'}`}>
              <Server size={15} className="mr-2 inline" /> My Customer Workspace
            </button>
            <span className="text-xs text-ink-500">Same account · Admin privileges retained</span>
          </div>
        )}

        {view !== 'master' && (
          <div className="mb-4 flex flex-wrap gap-1">
            {(['live', 'analytics', 'api'] as DashboardView[]).map((v) => (
              <button key={v} onClick={() => setView(v)} className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs ${view === v ? 'btn-volt' : 'btn-ghost'}`}>
                {v === 'live' ? 'Live Infrastructure' : v === 'analytics' ? 'Analytics' : 'API Hub'}
              </button>
            ))}
          </div>
        )}

        {isAdmin && view === 'master' && <AdminMasterPanel />}
        {view === 'live' && <ClientTelemetryPanel />}
        {view === 'analytics' && <ClientAnalyticsView />}
        {view === 'api' && <ApiView
            isAdmin={isAdmin}
            copyScript={copyScript}
            downloadScript={downloadScript}
            copyState={copyState}
            copyLoading={copyLoading}
            logs={logs}
            agentNodeId={agentNodeId}
            setAgentNodeId={setAgentNodeId}
            agentToken={agentToken}
            tokenLoading={tokenLoading}
            tokenError={tokenError}
            generateAgentToken={generateAgentToken}
          />}
      </main>

      {/* Hard paywall / Blockwall — locks controls when trial expires and not subscribed */}
      {session && !session.is_subscribed && isTrialExpired && <Blockwall onNavigate={onNavigate} />}
    </div>
  );
}

/* ---------- Nav ---------- */
function NavItem({
  id, current, onClick, icon, label,
}: {
  id: DashboardView; current: DashboardView; onClick: (v: DashboardView) => void; icon: React.ReactNode; label: string;
}) {
  const active = current === id;
  return (
    <button
      onClick={() => onClick(id)}
      className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm transition ${
        active ? 'bg-volt-500/10 text-volt-400 shadow-volt-glow-sm' : 'text-ink-300 hover:bg-ink-800/40 hover:text-ink-100'
      }`}
    >
      {icon} {label}
    </button>
  );
}

/* ---------- Authenticated customer telemetry ---------- */
function ClientTelemetryPanel() {
  const [telemetry, setTelemetry] = useState<any>(null);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    let active = true;

    async function loadTelemetry() {
      try {
        const { data } = await supabase.auth.getSession();
        const token = data.session?.access_token;
        if (!token) return;

        const response = await fetch('/api/telemetry?scope=customer', {
          cache: 'no-store',
          headers: { Authorization: `Bearer ${token}` },
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Unable to load customer telemetry');
        if (active) {
          setTelemetry(result?.node_id ? result : null);
          setError('');
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : 'Telemetry request failed');
      }
    }

    loadTelemetry();
    const poll = window.setInterval(loadTelemetry, 5000);
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      active = false;
      window.clearInterval(poll);
      window.clearInterval(clock);
    };
  }, []);

  const updatedAt = telemetry?.last_updated ? new Date(telemetry.last_updated).getTime() : NaN;
  const age = now - updatedAt;
  const status = !telemetry || !Number.isFinite(updatedAt) || age > 60000
    ? 'OFFLINE'
    : age > 10000 ? 'STALE' : 'LIVE';
  const metrics = telemetry?.metrics ?? {};

  return (
    <section className="card-surface rounded-xl p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-ink-100">Your Connected Hardware</h2>
          <p className="text-xs text-ink-400">Authenticated telemetry for your customer account</p>
        </div>
        <span className={`rounded-full px-3 py-1 text-xs font-semibold ${status === 'LIVE' ? 'bg-volt-500/15 text-volt-400' : status === 'STALE' ? 'bg-amber-500/15 text-amber-400' : 'bg-red-500/15 text-red-400'}`}>
          {status}
        </span>
      </div>
      {error && <p role="alert" className="mt-3 text-xs text-red-400">{error}</p>}
      {telemetry ? (
        <>
          <p className="mt-3 text-sm text-ink-200">{telemetry.node_id}</p>
          <p className="text-xs text-ink-400">{telemetry.hardware_type ?? 'Hardware details unavailable'}</p>
          <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <MetricValue label="CPU Utilization" value={metrics.cpu_utilization_percent} suffix="%" />
            <MetricValue label="RAM Utilization" value={metrics.ram_utilization_percent} suffix="%" />
            <MetricValue label="GPU Engine Peak" value={metrics.gpu_engine_peak_utilization_percent} suffix="%" />
            <MetricValue label="GPU Temperature" value={metrics.gpu_temperature_celsius} suffix="°C" />
          </div>
          <p className="mt-4 text-xs text-ink-400">Last updated: {new Date(telemetry.last_updated).toLocaleString()}</p>
        </>
      ) : (
        <p className="mt-4 text-sm text-ink-400">No telemetry has been assigned to this account yet. Generate a node token in API & Script Hub and start the Python agent.</p>
      )}
    </section>
  );
}

type ForecastApiResult = {
  tenant_id: string;
  status: string;
  forecast_status: string;
  model: string;
  interval_hours: number;
  forecast_kw: number[];
  forecast_energy_kwh: number[];
  holdout_evaluation: {
    scores?: {
      moving_average?: { mae?: number; wape_percent?: number | null };
    };
  };
  rolling_origin_evaluation?: { status?: string; origins?: number };
  input_quality: {
    sample_count: number;
    metric: string;
    unit: string;
    timestamp_start: string;
    timestamp_end: string;
    latest_age_seconds: number;
  };
};

type ForecastUiState =
  | 'config'
  | 'loading'
  | 'ready'
  | 'no-tenant'
  | 'no-history'
  | 'meter-required'
  | 'unavailable'
  | 'error';

function ClientAnalyticsView() {
  const apiBase = (import.meta.env.VITE_ECOVOLT_ORCHESTRATION_API_URL || '').replace(/\/+$/, '');
  const [tenantIds, setTenantIds] = useState<string[]>([]);
  const [selectedTenantId, setSelectedTenantId] = useState('');
  const [forecast, setForecast] = useState<ForecastApiResult | null>(null);
  const [state, setState] = useState<ForecastUiState>(apiBase ? 'loading' : 'config');
  const [message, setMessage] = useState(
    apiBase ? 'Checking your secure tenant connection…' : 'Forecast service is not connected to this website yet.'
  );
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    if (!apiBase) {
      setState('config');
      setMessage('Set VITE_ECOVOLT_ORCHESTRATION_API_URL in the website environment to connect the forecasting service.');
      return;
    }
    const controller = new AbortController();

    async function loadTenants() {
      setState('loading');
      setMessage('Resolving your account securely…');
      const { data, error } = await supabase.auth.getSession();
      const accessToken = data.session?.access_token;
      if (error || !accessToken) {
        setState('error');
        setMessage('Your secure session is unavailable. Please sign in again.');
        return;
      }

      const response = await fetch(`${apiBase}/v1/me/tenants`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: 'no-store',
        signal: controller.signal,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(typeof body.detail === 'string' ? body.detail : 'Unable to resolve your EcoVolt account.');
      }
      const ids = Array.isArray(body.tenant_ids)
        ? body.tenant_ids.filter((value: unknown): value is string => typeof value === 'string')
        : [];
      setTenantIds(ids);
      if (ids.length === 0) {
        setSelectedTenantId('');
        setForecast(null);
        setState('no-tenant');
        setMessage('No customer account is linked to this signed-in user yet.');
        return;
      }
      setSelectedTenantId((current) => ids.includes(current) ? current : ids[0]);
    }

    loadTenants().catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setState('error');
      setMessage(error instanceof Error ? error.message : 'Unable to connect to the forecasting service.');
    });

    return () => controller.abort();
  }, [apiBase, refreshKey]);

  useEffect(() => {
    if (!apiBase || !selectedTenantId) return;
    const controller = new AbortController();

    async function loadForecast() {
      setState('loading');
      setForecast(null);
      setMessage('Loading verified facility-power history…');
      const { data, error } = await supabase.auth.getSession();
      const accessToken = data.session?.access_token;
      if (error || !accessToken) {
        setState('error');
        setMessage('Your secure session is unavailable. Please sign in again.');
        return;
      }

      const response = await fetch(
        `${apiBase}/v1/tenants/${encodeURIComponent(selectedTenantId)}/forecast/latest`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ max_samples: 168, horizon: 6, holdout_size: 1, window: 6 }),
          cache: 'no-store',
          signal: controller.signal,
        }
      );
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const detail = typeof body.detail === 'string' ? body.detail : 'Forecast is not available yet.';
        if (response.status === 404) {
          setState('no-history');
          setMessage('At least three valid, timestamped meter readings are required before a forecast can be produced.');
        } else if (response.status === 422 && detail.toLowerCase().includes('facility power')) {
          setState('meter-required');
          setMessage('The connected node is sending host telemetry, but no facility_power_kw meter readings are available. Connect a supported facility power meter; CPU/GPU utilization is not converted into electricity use.');
        } else if (response.status === 503) {
          setState('unavailable');
          setMessage('Forecast storage or the orchestration service is not configured or is temporarily unavailable.');
        } else {
          setState('error');
          setMessage(detail);
        }
        return;
      }
      setForecast(body as ForecastApiResult);
      setState('ready');
      setMessage('Forecast generated from the latest tenant-scoped facility meter history.');
    }

    loadForecast().catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setState('error');
      setMessage(error instanceof Error ? error.message : 'Unable to load the forecast.');
    });

    return () => controller.abort();
  }, [apiBase, selectedTenantId, refreshKey]);

  const forecastPoints: ChartPoint[] = (forecast?.forecast_kw ?? []).map((value, index) => ({
    label: `+${index + 1}`,
    value,
  }));
  const totalForecastEnergy = forecast?.forecast_energy_kwh.reduce((sum, value) => sum + value, 0) ?? 0;
  const movingAverageScore = forecast?.holdout_evaluation.scores?.moving_average;
  const isLoading = state === 'loading';

  return (
    <div className="fade-in space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-ink-100">Energy & Performance Forecast</h1>
          <p className="text-sm text-ink-400">Measured facility-power history · advisory baseline only</p>
        </div>
        <div className="flex items-center gap-2">
          {tenantIds.length > 1 && (
            <select
              aria-label="Customer account"
              value={selectedTenantId}
              onChange={(event) => setSelectedTenantId(event.target.value)}
              className="rounded-lg border border-ink-700 bg-ink-900 px-3 py-2 text-xs text-ink-100"
            >
              {tenantIds.map((tenantId) => (
                <option key={tenantId} value={tenantId}>{tenantId.slice(0, 8)}…</option>
              ))}
            </select>
          )}
          <button
            type="button"
            onClick={() => setRefreshKey((value) => value + 1)}
            disabled={isLoading}
            className="btn-ghost rounded-lg px-3 py-2 text-xs"
          >
            <RefreshCw size={14} className={`mr-1 inline ${isLoading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {state !== 'ready' && (
        <section className="card-surface rounded-xl border border-amber-500/30 p-5" role="status" aria-live="polite">
          <div className="flex items-center gap-2 text-sm font-semibold text-amber-300">
            <AlertTriangle size={16} />
            {state === 'loading' ? 'Forecast service' :
              state === 'config' ? 'Forecast API not connected' :
              state === 'no-tenant' ? 'Customer account not linked' :
              state === 'no-history' ? 'Not enough meter history' :
              state === 'meter-required' ? 'Facility power meter required' :
              state === 'unavailable' ? 'Forecast service unavailable' : 'Forecast not available'}
          </div>
          <p className="mt-2 text-sm text-ink-300">{message}</p>
          <p className="mt-2 text-xs text-ink-400">
            No simulated energy use or savings are shown. Forecasting requires real, regularly sampled facility_power_kw measurements.
          </p>
        </section>
      )}

      {state === 'ready' && forecast && (
        <>
          <div className="grid gap-4 md:grid-cols-3">
            <div className="card-surface rounded-xl p-5">
              <p className="text-xs text-ink-400">Next interval power forecast</p>
              <p className="mt-2 text-2xl font-bold text-volt-400">
                {forecast.forecast_kw[0]?.toFixed(1) ?? 'N/A'} <span className="text-sm text-ink-400">kW</span>
              </p>
            </div>
            <div className="card-surface rounded-xl p-5">
              <p className="text-xs text-ink-400">Forecast energy · next {forecast.forecast_kw.length} intervals</p>
              <p className="mt-2 text-2xl font-bold text-volt-400">
                {totalForecastEnergy.toFixed(2)} <span className="text-sm text-ink-400">kWh</span>
              </p>
            </div>
            <div className="card-surface rounded-xl p-5">
              <p className="text-xs text-ink-400">History used</p>
              <p className="mt-2 text-2xl font-bold text-ink-100">
                {forecast.input_quality.sample_count} <span className="text-sm text-ink-400">samples</span>
              </p>
              <p className="mt-1 text-xs text-ink-500">Every {forecast.interval_hours} hour(s)</p>
            </div>
          </div>

          <section className="card-surface rounded-xl p-5">
            <div className="flex items-center gap-2 text-sm font-semibold text-ink-200">
              <BarChart3 size={16} className="text-volt-500" /> Forecasted facility power
            </div>
            <div className="mt-4">
              <LiveChart data={forecastPoints} color="#22c55e" unit="kW" height={210} />
            </div>
            <div className="mt-4 grid gap-3 text-xs text-ink-400 sm:grid-cols-2">
              <p>Chronological holdout MAE: {typeof movingAverageScore?.mae === 'number' ? `${movingAverageScore.mae.toFixed(2)} kW` : 'N/A'}</p>
              <p>Holdout WAPE: {typeof movingAverageScore?.wape_percent === 'number' ? `${movingAverageScore.wape_percent.toFixed(1)}%` : 'N/A'}</p>
              <p>Rolling-origin evaluation: {forecast.rolling_origin_evaluation?.status ?? 'not available'}</p>
              <p>Model: {forecast.model}</p>
            </div>
          </section>

          <section className="rounded-xl border border-ink-700/60 bg-ink-900/30 p-4">
            <p className="text-sm text-ink-300">{message}</p>
            <p className="mt-2 text-xs text-ink-500">
              Forecast only. Not measured savings, a guarantee, or permission to change hardware settings. Human review is required.
            </p>
          </section>
        </>
      )}
    </div>
  );
}

function MetricValue({ label, value, suffix }: { label: string; value: unknown; suffix: string }) {
  const display = typeof value === 'number' && Number.isFinite(value) ? `${value}${suffix}` : 'N/A';
  return (
    <div>
      <p className="text-xs text-ink-400">{label}</p>
      <p className="text-xl font-bold text-volt-400">{display}</p>
    </div>
  );
}

/* ---------- Live View ---------- */
function LiveView(props: {
  aiActive: boolean;
  toggleAi: () => void;
  gpuTemp: number;
  power: number;
  fan: number;
  tempHist: ChartPoint[];
  powerHist: ChartPoint[];
  fanHist: ChartPoint[];
  savings: number;
  logs: LogPacket[];
}) {
  const { aiActive, toggleAi, gpuTemp, power, fan, tempHist, powerHist, fanHist, savings, logs } = props;
  return (
    <div className="fade-in space-y-5">
      {/* header row */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-bold text-ink-100">Live Infrastructure</h1>
          <p className="text-sm text-ink-400">Below charts and savings are demo simulations, not measured customer results.</p>
        </div>
        <AiToggle active={aiActive} onClick={toggleAi} />
      </div>

      {/* savings counter */}
      <div className="card-surface relative overflow-hidden rounded-xl p-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-lg border border-volt-500/30 bg-volt-500/5 text-volt-400">
              <DollarSign size={20} />
            </div>
            <div>
              <p className="text-xs uppercase tracking-wider text-ink-400">Demo Savings Counter ($ USD)</p>
              <p className={`text-3xl font-extrabold tabular-nums ${aiActive ? 'text-volt-500 text-glow' : 'text-ink-300'}`}>
                ${savings.toLocaleString()}
              </p>
            </div>
          </div>
          <div className={`rounded-full px-3 py-1 text-xs font-semibold ${aiActive ? 'bg-volt-500/15 text-volt-400' : 'bg-ink-800 text-ink-400'}`}>
            {aiActive ? 'AI OPTIMIZING' : 'BASELINE'}
          </div>
        </div>
      </div>

      {/* 3 charts */}
      <div className="grid gap-5 lg:grid-cols-3">
        <ChartCard title="GPU Core Temperature" unit="°C" icon={<Gauge size={16} />} color="#f59e0b" data={tempHist} current={gpuTemp} currentUnit="°C" />
        <ChartCard title="Total Power Consumption" unit="kW" icon={<Zap size={16} />} color="#22c55e" data={powerHist} current={power} currentUnit="kW" />
        <ChartCard title="Cooling Fan Exhaust Speed" unit="RPM" icon={<Wind size={16} />} color="#38bdf8" data={fanHist} current={fan} currentUnit="RPM" />
      </div>

      {/* log terminal */}
      <LogTerminal logs={logs} />
    </div>
  );
}

function AiToggle({ active, onClick }: { active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`flex items-center gap-3 rounded-xl border px-4 py-3 transition ${
        active ? 'border-volt-500/60 bg-volt-500/10 shadow-volt-glow' : 'border-ink-700 bg-ink-900/40'
      }`}
    >
      <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-ink-950/60 text-volt-500">
        <Power size={18} />
      </div>
      <div className="text-left">
        <p className="text-sm font-semibold text-ink-100">AI Predictive Optimization</p>
    <p className="text-xs text-ink-400">
  {active ? 'Demo active — no hardware control' : 'Demo inactive — no hardware control'}
</p>
      </div>
      <span
        className={`relative ml-2 h-6 w-11 rounded-full transition ${active ? 'bg-volt-500' : 'bg-ink-600'}`}
      >
        <span
          className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all ${active ? 'left-[22px] shadow-volt-glow' : 'left-0.5'}`}
        />
      </span>
    </button>
  );
}

function ChartCard({
  title, unit, icon, color, data, current, currentUnit,
}: {
  title: string; unit: string; icon: React.ReactNode; color: string; data: ChartPoint[]; current: number; currentUnit: string;
}) {
  return (
    <div className="card-surface rounded-xl p-5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm text-ink-300">
          <span className="text-volt-500">{icon}</span> {title}
        </div>
        <span className="text-xs text-ink-400">{unit}</span>
      </div>
      <p className="mt-2 text-2xl font-bold text-ink-100">
        {current.toFixed(1)} <span className="text-sm text-ink-400">{currentUnit}</span>
      </p>
      <div className="mt-3">
        <LiveChart data={data} color={color} unit={unit} height={150} />
      </div>
    </div>
  );
}

function LogTerminal({ logs }: { logs: LogPacket[] }) {
  return (
    <div className="card-surface scanline relative overflow-hidden rounded-xl">
      <div className="flex items-center justify-between border-b border-ink-700/60 px-4 py-3">
        <div className="flex items-center gap-2 text-sm text-ink-200">
          <Terminal size={15} className="text-volt-500" /> API Log Terminal
        </div>
        <div className="flex items-center gap-1.5 text-xs text-volt-400">
          <span className="h-1.5 w-1.5 rounded-full bg-volt-500 animate-blink" /> streaming
        </div>
      </div>
      <div className="h-64 overflow-y-auto p-4 font-mono text-xs">
        {logs.length === 0 && <p className="text-ink-500">awaiting telemetry…</p>}
        {logs.map((l, i) => (
          <div key={i} className="py-1">
            <span className="text-ink-500">{l.t} </span>
            <span className={l.status === 'warn' ? 'text-amber-400' : 'text-volt-400'}>
              {l.status === 'warn' ? '⚠' : '✓'}
            </span>{' '}
            <span className="text-ink-200">
              {'{"status": "'}{l.status}{'", "gpu_temp": '}{l.gpu_temp}
              {', "power_usage": '}{l.power_usage}
              {', "fan_speed": '}{l.fan_speed}{'}'}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ---------- Analytics View ---------- */
function AnalyticsView({
  savings, aiActive, powerHist, tempHist,
}: {
  savings: number; aiActive: boolean; powerHist: ChartPoint[]; tempHist: ChartPoint[];
}) {
  const avgPower = powerHist.length ? powerHist.reduce((s, p) => s + p.value, 0) / powerHist.length : 0;
  const avgTemp = tempHist.length ? tempHist.reduce((s, p) => s + p.value, 0) / tempHist.length : 0;
  return (
    <div className="fade-in space-y-5">
      <div>
        <h1 className="text-xl font-bold text-ink-100">Energy Savings Analytics</h1>
        <p className="text-sm text-ink-400">Rolling 30-tick window · last 30s of agent decisions</p>
      </div>
      <div className="grid gap-5 lg:grid-cols-3">
        <StatBox icon={<DollarSign size={18} />} label="Capital Saved (MTD)" value={`$${savings.toLocaleString()}`} accent />
        <StatBox icon={<Zap size={18} />} label="Avg Power Draw" value={`${avgPower.toFixed(0)} kW`} />
        <StatBox icon={<Gauge size={18} />} label="Avg GPU Temp" value={`${avgTemp.toFixed(1)} °C`} />
      </div>
      <div className="card-surface rounded-xl p-5">
        <div className="flex items-center gap-2 text-sm text-ink-200">
          <BarChart3 size={15} className="text-volt-500" /> Power Consumption — 30s window
        </div>
        <div className="mt-4">
          <LiveChart data={powerHist} color="#22c55e" unit="kW" height={220} min={300} max={500} />
        </div>
      </div>
      <div className="card-surface rounded-xl p-5">
        <div className="flex items-center gap-2 text-sm text-ink-200">
          <Gauge size={15} className="text-volt-500" /> GPU Temperature — 30s window
        </div>
        <div className="mt-4">
          <LiveChart data={tempHist} color="#f59e0b" unit="°C" height={220} min={48} max={72} />
        </div>
      </div>
      {!aiActive && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm text-amber-300">
          <AlertTriangle size={15} /> Activate AI Predictive Optimization to begin accruing capital savings.
        </div>
      )}
    </div>
  );
}

function StatBox({ icon, label, value, accent }: { icon: React.ReactNode; label: string; value: string; accent?: boolean }) {
  return (
    <div className={`card-surface rounded-xl p-5 ${accent ? 'border-volt-500/40 shadow-volt-glow-sm' : ''}`}>
      <div className="flex items-center gap-2 text-xs text-ink-400">
        <span className={accent ? 'text-volt-500' : 'text-ink-400'}>{icon}</span> {label}
      </div>
      <p className={`mt-2 text-2xl font-bold ${accent ? 'text-volt-500 text-glow' : 'text-ink-100'}`}>{value}</p>
    </div>
  );
}

/* ---------- Three-step device onboarding ---------- */
function ApiView({ isAdmin, copyScript, downloadScript, copyState, copyLoading, logs, agentNodeId, setAgentNodeId, agentToken, tokenLoading, tokenError, generateAgentToken }: {
  isAdmin: boolean;
  copyScript: () => void;
  downloadScript: () => Promise<string | null>;
  copyState: boolean;
  copyLoading: boolean;
  logs: LogPacket[];
  agentNodeId: string;
  setAgentNodeId: (value: string) => void;
  agentToken: string;
  tokenLoading: boolean;
  tokenError: string;
  generateAgentToken: () => void;
}) {
  void logs;
  const [detectedDevice, setDetectedDevice] = useState<{ platform: string; cpuThreads: number; memoryGb: number | null } | null>(null);
  const [startCommandCopied, setStartCommandCopied] = useState(false);
  const [downloadReady, setDownloadReady] = useState(false);
  const [downloadedAgentFile, setDownloadedAgentFile] = useState('');
  const [onboardingState, setOnboardingState] = useState<any>(null);
  const [onboardingEvents, setOnboardingEvents] = useState<any[]>([]);
  const [onboardingError, setOnboardingError] = useState('');

  async function onboardingRequest(action: string, nodeId: string, device?: { platform: string; cpuThreads: number; memoryGb: number | null }) {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error('Sign in again to save onboarding progress.');
    const response = await fetch('/api/device-onboarding', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        action, node_id: nodeId, event_key: crypto.randomUUID(),
        ...(device ? { platform: device.platform, cpu_threads: device.cpuThreads || null, memory_gb: device.memoryGb } : {}),
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Unable to save onboarding progress.');
    setOnboardingError('');
    return result;
  }

  async function refreshOnboarding(nodeId?: string) {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    const accessToken = data.session?.access_token;
    if (!accessToken) return;
    const suffix = nodeId ? `?node_id=${encodeURIComponent(nodeId)}` : '';
    const response = await fetch(`/api/device-onboarding${suffix}`, {
      cache: 'no-store', headers: { Authorization: `Bearer ${accessToken}` },
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Unable to restore onboarding progress.');
    setOnboardingState(result.device || null);
    setOnboardingEvents(Array.isArray(result.events) ? result.events : []);
    if (result.device) {
      setAgentNodeId(result.device.node_id);
      setDetectedDevice({
        platform: result.device.platform || 'Unknown',
        cpuThreads: result.device.cpu_threads || 0,
        memoryGb: result.device.memory_gb ? Number(result.device.memory_gb) : null,
      });
    }
  }

  useEffect(() => {
    let active = true;
    refreshOnboarding().catch((error) => {
      if (active) setOnboardingError(error instanceof Error ? error.message : 'Onboarding restore failed.');
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!agentToken || !agentNodeId.trim()) return;
    let active = true;
    onboardingRequest('credential_created', agentNodeId.trim())
      .then(() => refreshOnboarding(agentNodeId.trim()))
      .catch((error) => {
        if (active) setOnboardingError(error instanceof Error ? error.message : 'Unable to save credential step.');
      });
    return () => { active = false; };
  }, [agentToken, agentNodeId]);

  async function detectDevice() {
    const userAgent = navigator.userAgent;
    const platform = /Windows/i.test(userAgent) ? 'Windows' : /Mac OS/i.test(userAgent) ? 'macOS' : /Linux/i.test(userAgent) ? 'Linux' : navigator.platform || 'Unknown platform';
    const cpuThreads = navigator.hardwareConcurrency || 0;
    const memoryGb = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null;
    const suffix = typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().slice(0, 8).toUpperCase()
      : Date.now().toString(36).toUpperCase();
    const nextNodeId = !agentNodeId.trim() || agentNodeId === 'Devesh-HP-Omen-Hybrid-Node'
      ? `ECOVOLT-${suffix}` : agentNodeId.trim();
    const detected = { platform, cpuThreads, memoryGb };
    setDetectedDevice(detected);
    setAgentNodeId(nextNodeId);
    setDownloadReady(false);
    try {
      await onboardingRequest('device_detected', nextNodeId, detected);
      await refreshOnboarding(nextNodeId);
    } catch (error) {
      setOnboardingError(error instanceof Error ? error.message : 'Device detection could not be saved.');
    }
  }

  async function downloadAndPrepare() {
    const downloadedFile = await downloadScript();
    if (!downloadedFile) return;
    setDownloadedAgentFile(downloadedFile);
    try {
      await onboardingRequest('agent_downloaded', agentNodeId.trim());
      await refreshOnboarding(agentNodeId.trim());
    } catch (error) {
      setOnboardingError(error instanceof Error ? error.message : 'Agent download step could not be saved.');
    }
    setDownloadReady(true);
    const command = `$ErrorActionPreference = 'Stop'; $agent = Join-Path $env:USERPROFILE 'Downloads\\${downloadedFile}'; if (-not (Test-Path -LiteralPath $agent)) { throw \"Downloaded agent not found: $agent\" }; if (-not (Get-Command python -ErrorAction SilentlyContinue)) { throw 'Python 3 is required. Install Python from python.org or your IT-approved software source.' }; python --version; python $agent`;
    try {
      await navigator.clipboard.writeText(command);
      setStartCommandCopied(true);
    } catch {
      setStartCommandCopied(false);
    }
  }

  return (
    <div className="fade-in space-y-5">
      <div>
        <h1 className="text-xl font-bold text-ink-100">Connect a Device</h1>
        <p className="text-sm text-ink-400">A simple three-step setup for your monitoring-only EcoVolt agent.</p>
      </div>

      <section className="card-surface rounded-xl p-5">
        <div className="flex items-center gap-3">
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-volt-500/15 text-sm font-bold text-volt-400">1</span>
          <div>
            <h2 className="text-sm font-semibold text-ink-100">Connect Device</h2>
            <p className="text-xs text-ink-400">Identify this computer and assign its unique EcoVolt node ID.</p>
          </div>
        </div>
        <button type="button" onClick={detectDevice} className="btn-volt mt-4 rounded-md px-3 py-2 text-xs">
          <Cpu size={14} className="mr-1.5 inline" /> {detectedDevice ? 'Refresh device detection' : 'Detect this device'}
        </button>
        {detectedDevice && (
          <div className="mt-3 rounded-lg border border-volt-500/25 bg-volt-500/5 p-3">
            <p className="text-xs font-semibold text-volt-400">Device environment detected</p>
            <p className="mt-1 text-xs text-ink-300">{detectedDevice.platform} · {detectedDevice.cpuThreads || 'Unknown'} logical CPU threads{detectedDevice.memoryGb ? ` · approximately ${detectedDevice.memoryGb} GB memory` : ''}</p>
            <p className="mt-1 text-[11px] text-ink-500">Exact CPU, GPU and sensor discovery is performed by the local agent after it starts; browsers do not expose those details to websites.</p>
          </div>
        )}
        <label className="mt-4 block text-xs text-ink-300" htmlFor="agent-node-id">EcoVolt node ID</label>
        <input id="agent-node-id" value={agentNodeId} onChange={(event) => { setAgentNodeId(event.target.value); setDownloadReady(false); }} disabled={Boolean(agentToken)} maxLength={128} className="input-field mt-1 w-full disabled:cursor-not-allowed disabled:opacity-60" />
        <p className="mt-1 text-[11px] text-ink-500">Use a unique ID for each computer. Keep it unchanged after creating its credential.</p>
      </section>

      <section className="card-surface rounded-xl p-5">
        <div className="flex items-center gap-3">
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-volt-500/15 text-sm font-bold text-volt-400">2</span>
          <div>
            <h2 className="text-sm font-semibold text-ink-100">Install & Start Agent</h2>
            <p className="text-xs text-ink-400">Create a private node credential, download the agent and prepare its start command.</p>
          </div>
        </div>
        {!agentToken ? (
          <button type="button" onClick={generateAgentToken} disabled={!detectedDevice || !agentNodeId.trim() || tokenLoading} className="btn-volt mt-4 rounded-md px-3 py-2 text-xs disabled:opacity-50">
            {tokenLoading ? 'Creating credential…' : 'Create node credential'}
          </button>
        ) : (
          <div className="mt-4 space-y-3">
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
              <p className="text-xs font-semibold text-amber-300">Private node credential — shown once</p>
              <code className="mt-2 block break-all text-xs text-ink-100">{agentToken}</code>
              <button type="button" onClick={() => navigator.clipboard.writeText(agentToken)} className="btn-ghost mt-2 rounded-md px-2 py-1 text-xs">Copy credential</button>
              <p className="mt-2 text-[11px] text-amber-200/80">Keep it private. Creating another credential for this same node replaces the previous one.</p>
            </div>
            <button type="button" onClick={downloadAndPrepare} className="btn-volt rounded-md px-3 py-2 text-xs">
              <Terminal size={14} className="mr-1.5 inline" /> Download agent + prepare start command
            </button>
            {downloadReady && (
              <div className="rounded-lg border border-volt-500/25 bg-volt-500/5 p-3">
                <p className="text-xs font-semibold text-volt-400">Agent download started — check your browser Downloads</p>
                <p className="mt-1 text-xs text-ink-300">Downloaded file: <code>{downloadedAgentFile}</code>. {startCommandCopied ? 'PowerShell start command copied. Open PowerShell and paste it.' : 'Open PowerShell and run the exact command shown below.'}</p>
                <code className="mt-2 block break-all text-[11px] text-ink-200">{`$ErrorActionPreference = 'Stop'; $agent = Join-Path $env:USERPROFILE 'Downloads\\${downloadedAgentFile}'; if (-not (Test-Path -LiteralPath $agent)) { throw "Downloaded agent not found: $agent" }; if (-not (Get-Command python -ErrorAction SilentlyContinue)) { throw 'Python 3 is required. Install Python from python.org or your IT-approved software source.' }; python --version; python $agent`}</code>
                <p className="mt-2 text-[11px] text-ink-500">When prompted, paste the private node credential into the local terminal. No third-party Python packages or pip installation are required. The agent uses documented operating-system interfaces and optional vendor tools when available; unsupported metrics remain null. It always sends telemetry to EcoVolt's stable production API domain, not a protected Preview URL. Preview and Production currently share the same Supabase database in this project.</p>
              </div>
            )}
          </div>
        )}
        {tokenError && <p role="alert" className="mt-3 text-xs text-red-400">{tokenError}</p>}
        <p className="mt-3 text-[11px] text-ink-500">The agent is monitoring-only. It does not control hardware. Unsupported GPU sensors remain unavailable rather than being simulated.</p>
      </section>

      <section className="card-surface rounded-xl p-5">
        <div className="flex items-center gap-3">
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-volt-500/15 text-sm font-bold text-volt-400">3</span>
          <div>
            <h2 className="text-sm font-semibold text-ink-100">Verify Connection</h2>
            <p className="text-xs text-ink-400">EcoVolt checks authenticated agent activity and real telemetry from the backend.</p>
          </div>
        </div>
        <p className="mt-3 text-xs text-ink-400">Start the local agent first, then run the checks below. LIVE appears only when fresh authenticated telemetry reaches EcoVolt.</p>
      </section>

      <section className="card-surface rounded-xl p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-semibold text-ink-100">Saved device onboarding progress</p>
          <span className="rounded-full bg-volt-500/10 px-2 py-1 text-[10px] font-semibold text-volt-400">
            {onboardingState?.status ? onboardingState.status.replace(/_/g, ' ').toUpperCase() : 'NOT SAVED'}
          </span>
        </div>
        {onboardingError && <p role="alert" className="mt-2 text-xs text-amber-300">{onboardingError}</p>}
        {onboardingState ? (
          <>
            <p className="mt-2 text-xs text-ink-300">{onboardingState.node_id} · Last updated {new Date(onboardingState.updated_at).toLocaleString()}</p>
            <p className="mt-1 text-[11px] text-ink-500">{onboardingEvents.length} recent onboarding event(s) loaded from your account history.</p>
          </>
        ) : (
          <p className="mt-2 text-xs text-ink-400">Complete device detection while signed in to save this computer to your account.</p>
        )}
      </section>

      <IntegrationStatusPanel isAdmin={isAdmin} agentNodeId={agentNodeId} />

      <div className="card-surface rounded-xl p-4">
        <p className="text-xs font-semibold text-ink-200">What the agent measures</p>
        <ul className="mt-2 space-y-1.5 text-xs text-ink-300">
          <li><code className="text-volt-400">cpu_utilization_percent</code> · measured CPU usage</li>
          <li><code className="text-volt-400">ram_utilization_percent</code> · measured system RAM usage</li>
          <li><code className="text-volt-400">gpu_engine_peak_utilization_percent</code> · Windows GPU engine peak, not total GPU usage</li>
          <li><code className="text-volt-400">gpu_adapter_memory</code> · per-adapter memory counters when Windows exposes them</li>
        </ul>
        <p className="mt-2 text-[11px] text-ink-500">GPU temperature, total GPU utilization, VRAM percentage and GPU power remain null until a verified sensor is available. No fake sensor values are sent.</p>
      </div>
    </div>
  );
}


/* ---------- Live backend integration verification ---------- */
type IntegrationCheck = {
  id: string;
  label: string;
  status: string;
  detail: string;
};

function IntegrationStatusPanel({ isAdmin, agentNodeId }: { isAdmin: boolean; agentNodeId: string }) {
  const [checks, setChecks] = useState<IntegrationCheck[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [lastChecked, setLastChecked] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let active = true;
    const timeout = window.setTimeout(async () => {
      setLoading(true);
      setError('');
      try {
        const { data: authData, error: sessionError } = await supabase.auth.getSession();
        if (sessionError) throw sessionError;
        const accessToken = authData.session?.access_token;
        if (!accessToken) throw new Error('Sign in again to verify the backend connection.');

        const params = new URLSearchParams();
        if (agentNodeId.trim()) params.set('node_id', agentNodeId.trim());
        const response = await fetch(`/api/integration-status?${params.toString()}`, {
          method: 'GET',
          cache: 'no-store',
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const result = await response.json();
        if (!response.ok && !Array.isArray(result.checks)) {
          throw new Error(result.error || 'Backend verification request failed.');
        }
        if (active) {
          const browserConfigured = Boolean(import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_ANON_KEY);
          const browserCheck: IntegrationCheck = {
            id: 'browser_supabase',
            label: 'Browser Supabase configuration',
            status: browserConfigured ? 'verified' : 'missing',
            detail: browserConfigured
              ? 'The public Supabase URL and publishable/anon key are available to the app.'
              : 'VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY is missing from this Preview build.',
          };
          setChecks([browserCheck, ...(Array.isArray(result.checks) ? result.checks : [])]);
          setLastChecked(new Date().toISOString());
          if (!response.ok) setError(result.error || 'Some backend checks could not run.');
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : 'Backend verification failed.');
      } finally {
        if (active) setLoading(false);
      }
    }, 450);

    return () => {
      active = false;
      window.clearTimeout(timeout);
    };
  }, [agentNodeId, isAdmin, refreshKey]);

  const statusLabel = (status: string) => {
    const labels: Record<string, string> = {
      verified: 'VERIFIED',
      ready: 'READY',
      connected: 'CONNECTED',
      live: 'LIVE',
      stale: 'STALE',
      not_seen: 'NOT SEEN',
      not_generated: 'NOT GENERATED',
      revoked: 'REVOKED',
      not_provisioned: 'NEEDS SETUP',
      missing: 'MISSING',
      error: 'ERROR',
      not_checked: 'NOT CHECKED',
    };
    return labels[status] || status.replace(/_/g, ' ').toUpperCase();
  };

  const isGood = (status: string) => ['verified', 'ready', 'connected', 'live'].includes(status);
  const isWarning = (status: string) => ['stale', 'not_seen', 'not_generated', 'revoked', 'not_provisioned', 'not_checked'].includes(status);

  return (
    <section className="card-surface rounded-xl p-5" aria-live="polite">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-ink-100">
            <Database size={16} className="text-volt-500" /> Live Integration Verification
          </h2>
          <p className="mt-1 text-xs text-ink-400">
            {isAdmin ? 'Admin system checks · server-side configuration and database connectivity' : 'Client account checks · your account, node credential and telemetry only'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setRefreshKey((value) => value + 1)}
          disabled={loading}
          className="btn-ghost inline-flex items-center gap-2 rounded-md px-3 py-2 text-xs disabled:opacity-50"
        >
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
          {loading ? 'Checking…' : 'Run checks again'}
        </button>
      </div>

      {error && <p role="alert" className="mt-3 rounded-lg border border-red-500/30 bg-red-500/5 p-3 text-xs text-red-300">{error}</p>}

      {loading && checks.length === 0 ? (
        <p className="mt-4 text-sm text-ink-400">Checking authenticated backend connectivity…</p>
      ) : (
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {checks.map((check) => {
            const good = isGood(check.status);
            const warning = isWarning(check.status);
            const tone = good ? 'border-volt-500/30 bg-volt-500/5 text-volt-400' : warning ? 'border-amber-500/30 bg-amber-500/5 text-amber-300' : 'border-red-500/30 bg-red-500/5 text-red-300';
            return (
              <div key={check.id} className={`rounded-lg border p-3 ${tone}`}>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-ink-100">{check.label}</p>
                  {good ? <CheckCircle2 size={15} /> : <CircleAlert size={15} />}
                </div>
                <p className="mt-2 text-[11px] font-bold tracking-wider">{statusLabel(check.status)}</p>
                <p className="mt-1 text-xs text-ink-400">{check.detail}</p>
              </div>
            );
          })}
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] text-ink-500">
          {lastChecked ? `Last checked: ${new Date(lastChecked).toLocaleString()}` : 'Waiting for verification'}
        </p>
        <p className="text-[11px] text-ink-500">Read-only checks · no token creation, telemetry writes or hardware changes</p>
      </div>
    </section>
  );
}

/* ---------- Admin Master Panel: verified database telemetry only ---------- */
type AdminTelemetryNode = {
  node_key: string;
  node_id: string;
  hardware_type: string | null;
  metrics: Record<string, unknown>;
  last_updated: string;
  account_assigned: boolean;
};

function getNodeStatus(lastUpdated: string, now: number): 'LIVE' | 'STALE' | 'OFFLINE' {
  const timestamp = new Date(lastUpdated).getTime();
  if (!Number.isFinite(timestamp) || timestamp > now) return 'OFFLINE';
  const age = now - timestamp;
  if (age <= 10_000) return 'LIVE';
  if (age <= 60_000) return 'STALE';
  return 'OFFLINE';
}

function metricText(value: unknown, suffix = ''): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${value}${suffix}` : '—';
}

function AdminMasterPanel() {
  const [nodes, setNodes] = useState<AdminTelemetryNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [currentTime, setCurrentTime] = useState(Date.now());
  const [lastRefresh, setLastRefresh] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    const fetchTelemetry = async () => {
      try {
        const { data: authData, error: sessionError } = await supabase.auth.getSession();
        if (sessionError) throw sessionError;
        const accessToken = authData.session?.access_token;
        if (!accessToken) throw new Error('Admin session expired. Please sign in again.');

        const response = await fetch('/api/telemetry', {
          cache: 'no-store',
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || `Telemetry API error: ${response.status}`);

        if (active) {
          setNodes(Array.isArray(result.nodes) ? result.nodes : []);
          setError('');
          setLastRefresh(new Date().toISOString());
          setLoading(false);
        }
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unable to load telemetry.');
          setLoading(false);
        }
      }
    };

    fetchTelemetry();
    const poll = window.setInterval(fetchTelemetry, 5000);
    const clock = window.setInterval(() => setCurrentTime(Date.now()), 1000);

    return () => {
      active = false;
      window.clearInterval(poll);
      window.clearInterval(clock);
    };
  }, []);

  const liveNodes = nodes.filter((node) => getNodeStatus(node.last_updated, currentTime) === 'LIVE').length;
  const staleNodes = nodes.filter((node) => getNodeStatus(node.last_updated, currentTime) === 'STALE').length;
  const offlineNodes = nodes.length - liveNodes - staleNodes;

  return (
    <div className="fade-in space-y-5">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-ink-100">
            <ShieldCheck size={20} className="text-volt-500" /> Global Master Panel
          </h1>
          <p className="text-sm text-ink-400">Founder / Super-Admin · verified telemetry across registered nodes</p>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-ink-700 bg-ink-900/60 px-3 py-1 text-xs text-ink-300">
          <span className={`h-1.5 w-1.5 rounded-full ${liveNodes > 0 ? 'bg-volt-500 animate-blink' : 'bg-ink-500'}`} />
          {liveNodes} live nodes
        </span>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/5 p-3 text-sm text-red-300">
          Telemetry could not be refreshed: {error}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <AdminStat icon={<Server size={18} />} label="Registered Telemetry Nodes" value={nodes.length.toLocaleString()} accent />
        <AdminStat icon={<Activity size={18} />} label="Live Nodes" value={liveNodes.toLocaleString()} />
        <AdminStat icon={<AlertTriangle size={18} />} label="Stale Nodes" value={staleNodes.toLocaleString()} />
        <AdminStat icon={<Server size={18} />} label="Offline Nodes" value={offlineNodes.toLocaleString()} />
      </div>

      <section className="card-surface overflow-hidden rounded-xl">
        <div className="flex flex-col gap-1 border-b border-ink-700/60 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-semibold text-ink-100">Hardware telemetry by node</h2>
            <p className="text-xs text-ink-400">Latest stored measurement per node · refreshes every 5 seconds</p>
          </div>
          <span className="text-xs text-ink-400">
            {lastRefresh ? `Refreshed ${new Date(lastRefresh).toLocaleTimeString()}` : 'Waiting for first refresh'}
          </span>
        </div>

        {loading ? (
          <p className="p-5 text-sm text-ink-400">Loading verified telemetry…</p>
        ) : nodes.length === 0 ? (
          <div className="p-5">
            <p className="text-sm font-medium text-ink-200">No telemetry records found.</p>
            <p className="mt-1 text-xs text-ink-400">When a customer agent sends its first authenticated reading, that node will appear here. No demo clients or estimated values are shown.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[920px] text-left text-sm">
              <thead className="border-b border-ink-700/60 text-xs uppercase tracking-wider text-ink-400">
                <tr>
                  <th className="px-4 py-3 font-medium">Node</th>
                  <th className="px-4 py-3 font-medium">Hardware</th>
                  <th className="px-4 py-3 font-medium">CPU</th>
                  <th className="px-4 py-3 font-medium">RAM</th>
                  <th className="px-4 py-3 font-medium">GPU Temp</th>
                  <th className="px-4 py-3 font-medium">GPU Engine</th>
                  <th className="px-4 py-3 font-medium">Account</th>
                  <th className="px-4 py-3 font-medium">Last Seen</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {nodes.map((node) => {
                  const status = getNodeStatus(node.last_updated, currentTime);
                  const statusClass = status === 'LIVE'
                    ? 'bg-volt-500/15 text-volt-400'
                    : status === 'STALE'
                      ? 'bg-amber-500/15 text-amber-400'
                      : 'bg-red-500/10 text-red-400';
                  return (
                    <tr key={node.node_key} className="border-b border-ink-700/40 last:border-0 hover:bg-ink-800/30">
                      <td className="px-4 py-3 font-mono text-xs text-volt-400">{node.node_id}</td>
                      <td className="max-w-[220px] px-4 py-3 text-xs text-ink-300">{node.hardware_type || 'Not reported'}</td>
                      <td className="px-4 py-3 tabular-nums text-ink-200">{metricText(node.metrics?.cpu_utilization_percent, '%')}</td>
                      <td className="px-4 py-3 tabular-nums text-ink-200">{metricText(node.metrics?.ram_utilization_percent, '%')}</td>
                      <td className="px-4 py-3 tabular-nums text-ink-200">{metricText(node.metrics?.gpu_temperature_celsius, '°C')}</td>
                      <td className="px-4 py-3 tabular-nums text-ink-200">{metricText(node.metrics?.gpu_engine_peak_utilization_percent ?? node.metrics?.gpu_utilization_percent, '%')}</td>
                      <td className="px-4 py-3 text-xs text-ink-300">{node.account_assigned ? 'Assigned' : 'Unassigned legacy'}</td>
                      <td className="px-4 py-3 text-xs text-ink-300">{new Date(node.last_updated).toLocaleString()}</td>
                      <td className="px-4 py-3"><span className={`rounded-full px-2 py-1 text-[11px] font-semibold ${statusClass}`}>{status}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <p className="text-xs text-ink-500">
        Only values stored in telemetry_readings are displayed. GPU counts, facility power, cooling energy, AI activity and savings are not inferred from CPU/RAM telemetry.
      </p>
    </div>
  );
}

function AdminStat({ icon, label, value, accent }: { icon: React.ReactNode; label: string; value: string; accent?: boolean }) {
  return (
    <div className={`card-surface rounded-xl p-5 ${accent ? 'border-volt-500/40 shadow-volt-glow-sm' : ''}`}>
      <div className="flex items-center gap-2 text-xs text-ink-400">
        <span className={accent ? 'text-volt-500' : 'text-ink-400'}>{icon}</span> {label}
      </div>
      <p className={`mt-2 text-2xl font-bold tabular-nums ${accent ? 'text-volt-500 text-glow' : 'text-ink-100'}`}>{value}</p>
    </div>
  );
}
