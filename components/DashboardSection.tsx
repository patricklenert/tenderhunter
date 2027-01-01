"use client";

import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Chip,
  FormControl,
  InputLabel,
  MenuItem,
  Paper,
  Select,
  type SelectChangeEvent,
  TextField,
  Typography,
  useMediaQuery,
} from "@mui/material";
import { ArrowUpRight, Check, ChevronDown, Download, Radar, Rocket, SlidersHorizontal } from "lucide-react";
import { TenderDetailDrawer, type FollowState, type TenderDetailItem } from "@/components/TenderDetailDrawer";
import { CompanySelector, type UserCompany } from "@/components/CompanySelector";
import { useSession } from "@/lib/auth-client";
import { FIT_SCORE_LEVELS, getFitScoreTier } from "@/lib/fit-score";
import { PaywallPanel } from "@/components/billing/PaywallPanel";

type ViewState = "setup" | "discover" | "results";
type StepState = "pending" | "active" | "done";
type SortKey = "winProbability" | "fit" | "coverage" | "effort" | "title";
type StatusFilter = "all" | "ok" | "stop";
type FitFilter = "all" | "50" | "75";
type ExportFormat = "csv" | "pdf";

const RESULT_FILTER_STORAGE_KEY = "tenderhunter:result-filters";
const PAGE_SIZE_OPTIONS = [6, 12, 24] as const;

type PageSize = (typeof PAGE_SIZE_OPTIONS)[number];

interface ExtractedData {
  name?: string;
  capabilities?: string[];
  certifications?: string[];
  regions?: string[];
  team_size?: number;
  description?: string;
  logo_url?: string | null;
}

type MatchedTender = TenderDetailItem;

interface DiscoverStartResponse {
  company: { id: number; name: string };
  extracted: ExtractedData;
  matched: MatchedTender[];
  sessionStartedAt: string;
  discoveryId?: string;
  cached?: boolean;
  error?: string;
}

interface PipelineStep {
  key: "scrape" | "profile" | "crawl" | "score";
  label: string;
  status: StepState;
}

interface DiscoveryStatus {
  phase: "processing" | "completed" | "failed";
  error: string | null;
  summary: {
    matchCount: number;
    pendingJobs: number;
    runningJobs: number;
    failedJobs: number;
  };
  queueLanes: Array<{ type: string; count: number }>;
  steps: PipelineStep[];
}

interface DiscoverStatusResponse {
  company: { id: number; name: string };
  matched: MatchedTender[];
  status: DiscoveryStatus;
  error?: string;
}

interface DiscoverSession {
  company: { id: number; name: string };
  extracted: ExtractedData;
  sessionStartedAt: string;
  discoveryId?: string;
  cached?: boolean;
}

interface PreviewMatch {
  rank: number;
  tenderId: number;
  title: string;
  source: string;
  url: string | null;
  deadlineAt: string | null;
  fit: number;
  reason: string;
}

interface PreviewResponse {
  preview: {
    id: string;
    status: "queued" | "processing" | "completed" | "failed" | "expired";
    company: { name?: string; industry?: string | null; capabilities?: string[]; regions?: string[] } | null;
    matches: PreviewMatch[];
    errorCode: string | null;
    expiresAt: string | null;
  };
}

interface ResultData {
  company: { id: number; name: string };
  extracted: ExtractedData;
  matched: MatchedTender[];
}

const PIPELINE_STEPS: ReadonlyArray<Pick<PipelineStep, "key" | "label">> = [
  { key: "scrape", label: "Website laden" },
  { key: "profile", label: "Unternehmensprofil erkennen" },
  { key: "crawl", label: "Ausschreibungen suchen" },
  { key: "score", label: "Passung berechnen" },
];

const JOB_LABELS: Record<string, string> = {
  crawl_sources: "Quellen",
  fetch_documents: "Dokumente",
  parse_documents: "Texte",
  structure_tender: "Strukturierung",
  score_tender: "Passung bewerten",
  generate_insight: "Bewertung erstellen",
  notify_company: "Benachrichtigung",
};

const VALID_SORT_KEYS: ReadonlyArray<SortKey> = ["winProbability", "fit", "coverage", "effort", "title"];
const VALID_STATUS_FILTERS: ReadonlyArray<StatusFilter> = ["all", "ok", "stop"];
const VALID_FIT_FILTERS: ReadonlyArray<FitFilter> = ["all", "50", "75"];

const buildSteps = (overrides: Partial<Record<PipelineStep["key"], StepState>> = {}): PipelineStep[] =>
  PIPELINE_STEPS.map((step) => ({
    ...step,
    status: overrides[step.key] ?? "pending",
  }));

const formatLaneLabel = (type: string): string => JOB_LABELS[type] ?? type.replaceAll("_", " ");

const buildTenderSearchText = (tender: MatchedTender): string =>
  [tender.title, tender.source, tender.url ?? "", tender.explanation ?? "", ...tender.actions, ...tender.missingItems]
    .join(" ")
    .toLowerCase();

const slugifyFilename = (value: string): string =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase() || "export";

const escapeCsv = (value: string | number | boolean | null | undefined): string =>
  `"${String(value ?? "").replaceAll("\"", "\"\"")}"`;

const downloadBlob = (blob: Blob, filename: string) => {
  const url = window.URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.URL.revokeObjectURL(url);
};

const isSortKey = (value: unknown): value is SortKey => typeof value === "string" && VALID_SORT_KEYS.includes(value as SortKey);

const isStatusFilter = (value: unknown): value is StatusFilter =>
  typeof value === "string" && VALID_STATUS_FILTERS.includes(value as StatusFilter);

const isFitFilter = (value: unknown): value is FitFilter => typeof value === "string" && VALID_FIT_FILTERS.includes(value as FitFilter);

const isPageSize = (value: unknown): value is PageSize => typeof value === "number" && PAGE_SIZE_OPTIONS.includes(value as PageSize);

const filterAndSortTenders = (
  tenders: MatchedTender[],
  options: {
    search: string;
    source: string;
    status: StatusFilter;
    fit: FitFilter;
    sort: SortKey;
  },
) => {
  const search = options.search.trim().toLowerCase();

  return [...tenders]
    .filter((tender) => {
      if (options.source !== "all" && tender.source !== options.source) {
        return false;
      }

      if (options.status === "ok" && tender.killSwitch) {
        return false;
      }

      if (options.status === "stop" && !tender.killSwitch) {
        return false;
      }

      if (options.fit !== "all" && tender.fit < Number(options.fit)) {
        return false;
      }

      if (search && !buildTenderSearchText(tender).includes(search)) {
        return false;
      }

      return true;
    })
    .sort((left, right) => {
      switch (options.sort) {
        case "fit":
          return right.fit - left.fit || right.winProbability - left.winProbability;
        case "coverage":
          return right.requirementCoverage - left.requirementCoverage || right.fit - left.fit;
        case "effort":
          return left.effort - right.effort || right.winProbability - left.winProbability;
        case "title":
          return left.title.localeCompare(right.title, "de");
        case "winProbability":
        default:
          return right.winProbability - left.winProbability || right.fit - left.fit;
      }
    });
};

function AnimatedCounter({ target, duration = 1200 }: { target: number; duration?: number }) {
  const [value, setValue] = useState(0);
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const startRef = useRef<number | null>(null);
  const frameRef = useRef<number | null>(null);

  useEffect(() => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }

    if (target === 0 || reduceMotion) {
      setValue(target);
      return;
    }

    startRef.current = null;
    const step = (timestamp: number) => {
      if (startRef.current === null) startRef.current = timestamp;
      const elapsed = timestamp - startRef.current;
      const progress = Math.min(elapsed / duration, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      setValue(Math.round(eased * target));
      if (progress < 1) {
        frameRef.current = requestAnimationFrame(step);
      }
    };

    frameRef.current = requestAnimationFrame(step);

    return () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
      }
    };
  }, [duration, reduceMotion, target]);

  return <>{value}</>;
}

function MetricBar({ value }: { value: number }) {
  const barColor = FIT_SCORE_LEVELS[getFitScoreTier(value)].color;

  return (
    <Box sx={{ display: "flex", alignItems: "center", gap: 1.5 }}>
      <Box sx={{ flex: 1, height: 8, borderRadius: 4, bgcolor: "background.default", overflow: "hidden" }}>
        <Box
          sx={{
            height: "100%",
            borderRadius: 4,
            bgcolor: barColor,
            width: `${Math.max(0, Math.min(100, value))}%`,
            transition: (theme) => theme.transitions.create("width", { duration: theme.transitions.duration.short }),
          }}
        />
      </Box>
      <Typography
        variant="body2"
        sx={{
          fontWeight: 600,
          minWidth: 40,
          textAlign: "right",
          fontVariantNumeric: "tabular-nums"
        }}>
        {value}%
      </Typography>
    </Box>
  );
}

function SummaryCard({
  label,
  value,
  detail,
}: {
  label: string;
  value: string | number;
  detail?: string;
}) {
  return (
    <Paper variant="outlined" sx={{ p: 1.5, borderRadius: 2 }}>
      <Typography
        variant="caption"
        sx={{
          fontWeight: 600,
          textTransform: "uppercase",
          letterSpacing: "0.05em",
          color: "text.secondary"
        }}>
        {label}
      </Typography>
      <Typography
        variant="h5"
        component="p"
        sx={{
          fontWeight: 600,
          mt: 1,
          lineHeight: 1,
          fontVariantNumeric: "tabular-nums",
          color: "text.primary"
        }}>
        {value}
      </Typography>
      {detail ? (
        <Typography
          variant="caption"
          sx={{
            color: "text.secondary",
            mt: 1,
            display: "block"
          }}>
          {detail}
        </Typography>
                  ) : null}
    </Paper>
  );
}

function DetailMetric({ label, value }: { label: string; value: string | number }) {
  return (
    <Box sx={{ borderRadius: 2, bgcolor: "background.default", px: 1.5, py: 1 }}>
      <Typography
        variant="caption"
        sx={{
          fontWeight: 600,
          textTransform: "uppercase",
          letterSpacing: "0.05em",
          color: "text.secondary"
        }}>
        {label}
      </Typography>
      <Typography
        variant="body2"
        sx={{
          fontWeight: 600,
          mt: 0.5,
          fontVariantNumeric: "tabular-nums",
          color: "text.primary"
        }}>
        {value}
      </Typography>
    </Box>
  );
}

function TagList({ items, emptyLabel }: { items?: string[]; emptyLabel: string }) {
  if (!items || items.length === 0) {
    return (
      <Typography variant="body2" sx={{
        color: "text.secondary"
      }}>{emptyLabel}</Typography>
    );
  }

  return (
    <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
      {items.map((item) => (
        <Chip
          key={item}
          label={item}
          size="small"
          sx={{ bgcolor: "action.hover", color: "text.primary", fontWeight: 500, fontSize: "0.6875rem", height: 22, borderRadius: 1 }}
        />
      ))}
    </Box>
  );
}

function QueueLaneList({ lanes }: { lanes: Array<{ type: string; count: number }> }) {
  if (lanes.length === 0) {
    return (
      <Typography variant="body2" sx={{
        color: "text.secondary"
      }}>Noch keine Verarbeitungsschritte sichtbar.</Typography>
    );
  }

  const maxCount = lanes.reduce((currentMax, lane) => Math.max(currentMax, lane.count), 1);

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 1.5 }}>
      {lanes.map((lane) => (
        <Box key={lane.type} sx={{ display: "flex", flexDirection: "column", gap: 0.75 }}>
          <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 2 }}>
            <Typography
              variant="caption"
              sx={{
                fontWeight: 500,
                color: "text.secondary"
              }}>
              {formatLaneLabel(lane.type)}
            </Typography>
            <Typography
              variant="caption"
              sx={{
                color: "text.secondary",
                fontVariantNumeric: "tabular-nums"
              }}>
              {lane.count}
            </Typography>
          </Box>
          <Box sx={{ height: 4, borderRadius: 2, bgcolor: "background.default", overflow: "hidden" }}>
            <Box
              sx={{
                height: "100%",
                borderRadius: 2,
                bgcolor: "primary.main",
                width: `${Math.max(8, Math.round((lane.count / maxCount) * 100))}%`,
                transition: (theme) => theme.transitions.create("width", { duration: theme.transitions.duration.short }),
              }}
            />
          </Box>
        </Box>
      ))}
    </Box>
  );
}

function PaginationControls({
  currentPage,
  totalPages,
  pageStart,
  pageEnd,
  totalItems,
  onPageChange,
}: {
  currentPage: number;
  totalPages: number;
  pageStart: number;
  pageEnd: number;
  totalItems: number;
  onPageChange: (page: number) => void;
}) {
  if (totalItems === 0) {
    return null;
  }

  return (
    <Paper
      variant="outlined"
      sx={{
        display: "flex",
        flexDirection: { xs: "column", sm: "row" },
        alignItems: { sm: "center" },
        justifyContent: "space-between",
        gap: 1.5,
        borderRadius: 2,
        px: 2,
        py: 1,
      }}
    >
      <Typography variant="body2" sx={{
        color: "text.secondary"
      }}>
        Zeige {pageStart}-{pageEnd} von {totalItems} Treffern
      </Typography>

      <Box sx={{ display: "flex", alignItems: "center", gap: 1, alignSelf: { xs: "flex-start", sm: "auto" } }}>
        <Button
          size="small"
          variant="outlined"
          onClick={() => onPageChange(currentPage - 1)}
          disabled={currentPage <= 1}
          sx={{ textTransform: "none", fontSize: "0.75rem", fontWeight: 600 }}
        >
          Zurück
        </Button>
        <Typography
          variant="caption"
          sx={{
            color: "text.secondary",
            minWidth: 96,
            textAlign: "center"
          }}>
          Seite {currentPage} / {totalPages}
        </Typography>
        <Button
          size="small"
          variant="outlined"
          onClick={() => onPageChange(currentPage + 1)}
          disabled={currentPage >= totalPages}
          sx={{ textTransform: "none", fontSize: "0.75rem", fontWeight: 600 }}
        >
          Weiter
        </Button>
      </Box>
    </Paper>
  );
}

function MatchCard({
  tender,
  index,
  live = false,
  onOpenDetails,
}: {
  tender: MatchedTender;
  index: number;
  live?: boolean;
  onOpenDetails: (tender: MatchedTender) => void;
}) {
  const preview = tender.explanation
    ? tender.explanation.length > 170
      ? `${tender.explanation.slice(0, 167)}...`
      : tender.explanation
    : "Detailbewertung folgt, sobald die Insight-Pipeline fertig ist.";

  return (
    <Paper
      variant="outlined"
      sx={{
        p: 1.5,
        borderRadius: 2,
        transition: (theme) => theme.transitions.create("border-color", { duration: theme.transitions.duration.short }),
        "&:hover": { borderColor: "primary.main", borderOpacity: 0.3 },
        opacity: 0,
        animation: "fadeIn 0.4s ease-out forwards",
        animationDelay: `${index * 60}ms`,
        "@media (prefers-reduced-motion: reduce)": {
          animation: "none",
          opacity: 1,
        },
        "@keyframes fadeIn": {
          from: { opacity: 0, transform: "translateY(8px)" },
          to: { opacity: 1, transform: "translateY(0)" },
        },
      }}
    >
      <Box sx={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 2, mb: 1.5 }}>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 0.5, flexWrap: "wrap" }}>
            <Typography
              variant="caption"
              sx={{
                fontWeight: 600,
                color: "text.secondary",
                fontVariantNumeric: "tabular-nums"
              }}>
              #{index + 1}
            </Typography>
            {live ? <Chip label="Live" size="small" color="primary" sx={{ height: 20, fontSize: "0.65rem", fontWeight: 700 }} /> : null}
          </Box>
          <Typography
            variant="body2"
            sx={{
              fontWeight: 600,
              lineHeight: 1.375,
              fontSize: "0.9375rem",
              color: "text.primary"
            }}>
            {tender.title || `Ausschreibung #${tender.id}`}
          </Typography>
          <Typography
            variant="caption"
            sx={{
              color: "text.secondary",
              mt: 0.5,
              display: "block"
            }}>
            {tender.source}
          </Typography>
        </Box>
        {tender.killSwitch ? (
          <Chip label="Stopp" size="small" color="error" sx={{ flexShrink: 0, fontWeight: 700, height: 22, fontSize: "0.6875rem" }} />
        ) : (
          <Chip label="OK" size="small" color="success" sx={{ flexShrink: 0, fontWeight: 700, height: 22, fontSize: "0.6875rem" }} />
        )}
      </Box>

      <Box sx={{ display: "flex", flexDirection: "column", gap: 1.5 }}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 2 }}>
          <Typography
            variant="caption"
            sx={{
              color: "text.secondary",
              width: 80,
              flexShrink: 0
            }}>
            Passung
          </Typography>
          <Box sx={{ flex: 1 }}>
            <MetricBar value={tender.fit} />
          </Box>
        </Box>
        <Box sx={{ display: "flex", alignItems: "center", gap: 2 }}>
          <Typography
            variant="caption"
            sx={{
              color: "text.secondary",
              width: 80,
              flexShrink: 0
            }}>
            Gewinnchance
          </Typography>
          <Box sx={{ flex: 1 }}>
            <MetricBar value={tender.winProbability} />
          </Box>
        </Box>

        <Box sx={{ display: "grid", gap: 1, gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" } }}>
          <DetailMetric label="Anforderungsdeckung" value={`${tender.requirementCoverage}%`} />
          <DetailMetric label="Aufwand" value={`${tender.effort}%`} />
        </Box>

        <Box sx={{ borderRadius: 2, bgcolor: "background.default", px: 1.5, py: 1 }}>
          <Typography
            variant="caption"
            sx={{
              fontWeight: 600,
              textTransform: "uppercase",
              letterSpacing: "0.05em",
              color: "text.secondary",
              mb: 0.5,
              display: "block",
              fontSize: "0.6875rem"
            }}>
            Kurzbewertung
          </Typography>
          <Typography
            variant="body2"
            sx={{
              color: "text.secondary",
              lineHeight: 1.5,
              fontSize: "0.9375rem"
            }}>
            {preview}
          </Typography>
        </Box>

        <Box sx={{ display: "flex", flexDirection: { xs: "column", sm: "row" }, alignItems: { sm: "center" }, justifyContent: "space-between", gap: 1.5 }}>
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
            <Typography variant="caption" sx={{
              color: "text.secondary"
            }}>{tender.actions.length} Schritte</Typography>
            <Typography variant="caption" sx={{
              color: "text.secondary"
            }}>{tender.missingItems.length} Unterlagen</Typography>
          </Box>

          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
            {tender.url ? (
              <Button
                component="a"
                href={tender.url}
                target="_blank"
                rel="noreferrer"
                variant="outlined"
                size="small"
                sx={{ textTransform: "none", fontSize: "0.75rem", fontWeight: 500 }}
                endIcon={<ArrowUpRight size={14} />}
              >
                Quelle
              </Button>
            ) : null}
            <Button
              variant="contained"
              size="small"
              sx={{ textTransform: "none", fontSize: "0.75rem", fontWeight: 600 }}
              onClick={() => onOpenDetails(tender)}
            >
              Details ansehen
            </Button>
          </Box>
        </Box>
      </Box>
    </Paper>
  );
}

interface DashboardSectionProps {
  openAuth: (tab?: "login" | "register") => void;
}

export function DashboardSection({ openAuth }: DashboardSectionProps) {
  const { data: authSession } = useSession();
  const [state, setState] = useState<ViewState>("setup");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [steps, setSteps] = useState<PipelineStep[]>(() => buildSteps());
  const [matchCount, setMatchCount] = useState(0);
  const [data, setData] = useState<ResultData | null>(null);
  const [session, setSession] = useState<DiscoverSession | null>(null);
  const [liveMatches, setLiveMatches] = useState<MatchedTender[]>([]);
  const [status, setStatus] = useState<DiscoveryStatus | null>(null);
  const [sortKey, setSortKey] = useState<SortKey>("winProbability");
  const [search, setSearch] = useState("");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [fitFilter, setFitFilter] = useState<FitFilter>("all");
  const [pageSize, setPageSize] = useState<PageSize>(PAGE_SIZE_OPTIONS[0]);
  const [currentPage, setCurrentPage] = useState(1);
  const [selectedTender, setSelectedTender] = useState<MatchedTender | null>(null);
  const [exportingFormat, setExportingFormat] = useState<ExportFormat | null>(null);
  const [preferencesHydrated, setPreferencesHydrated] = useState(false);
  const [followStates, setFollowStates] = useState<Record<number, FollowState>>({});
  const [followErrors, setFollowErrors] = useState<Record<number, string>>({});
  const [showPremiumGate, setShowPremiumGate] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewResponse["preview"] | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);

  const resultTenders = data?.matched ?? [];
  const filteredResultTenders = filterAndSortTenders(resultTenders, {
    search,
    source: sourceFilter,
    status: statusFilter,
    fit: fitFilter,
    sort: sortKey,
  });
  const sourceOptions = Array.from(new Set(resultTenders.map((tender) => tender.source))).sort((left, right) => left.localeCompare(right, "de"));
  const activeCompanyName = data?.company.name ?? session?.company.name ?? "";
  const activeCompanyId = data?.company.id ?? session?.company.id ?? null;
  const totalPages = Math.max(1, Math.ceil(filteredResultTenders.length / pageSize));
  const safeCurrentPage = Math.min(currentPage, totalPages);
  const paginatedResultTenders = filteredResultTenders.slice((safeCurrentPage - 1) * pageSize, safeCurrentPage * pageSize);
  const pageStart = filteredResultTenders.length === 0 ? 0 : (safeCurrentPage - 1) * pageSize + 1;
  const pageEnd = filteredResultTenders.length === 0 ? 0 : Math.min(safeCurrentPage * pageSize, filteredResultTenders.length);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(RESULT_FILTER_STORAGE_KEY);
      if (!stored) {
        return;
      }

      const parsed = JSON.parse(stored) as Record<string, unknown>;

      if (typeof parsed.search === "string") {
        setSearch(parsed.search);
      }

      if (typeof parsed.sourceFilter === "string") {
        setSourceFilter(parsed.sourceFilter);
      }

      if (isSortKey(parsed.sortKey)) {
        setSortKey(parsed.sortKey);
      }

      if (isStatusFilter(parsed.statusFilter)) {
        setStatusFilter(parsed.statusFilter);
      }

      if (isFitFilter(parsed.fitFilter)) {
        setFitFilter(parsed.fitFilter);
      }

      if (isPageSize(parsed.pageSize)) {
        setPageSize(parsed.pageSize);
      }
    } catch {
      window.localStorage.removeItem(RESULT_FILTER_STORAGE_KEY);
    } finally {
      setPreferencesHydrated(true);
    }
  }, []);

  useEffect(() => {
    if (!preferencesHydrated) {
      return;
    }

    window.localStorage.setItem(
      RESULT_FILTER_STORAGE_KEY,
      JSON.stringify({
        search,
        sourceFilter,
        sortKey,
        statusFilter,
        fitFilter,
        pageSize,
      }),
    );
  }, [preferencesHydrated, search, sourceFilter, sortKey, statusFilter, fitFilter, pageSize]);

  useEffect(() => {
    if (resultTenders.length > 0 && sourceFilter !== "all" && !sourceOptions.includes(sourceFilter)) {
      setSourceFilter("all");
    }
  }, [resultTenders.length, sourceFilter, sourceOptions]);

  useEffect(() => {
    setCurrentPage(1);
  }, [search, sourceFilter, sortKey, statusFilter, fitFilter, pageSize, data?.company.id]);

  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [currentPage, totalPages]);

  useEffect(() => {
    if (state !== "discover" || !session) return;

    let cancelled = false;
    let timer: number | null = null;

    const poll = async () => {
      try {
        const params = new URLSearchParams({
          companyId: String(session.company.id),
          since: session.sessionStartedAt,
        });
        if (session.discoveryId) {
          params.set("discoveryId", session.discoveryId);
        }
        const res = await fetch(`/api/discover?${params.toString()}`, { cache: "no-store" });
        const json = (await res.json()) as DiscoverStatusResponse;
        if (!res.ok) {
          if (res.status === 402) {
            setShowPremiumGate(true);
            setSession(null);
            setState("setup");
            return;
          }
          throw new Error(json.error ?? "Fehler bei der Statusabfrage.");
        }
        if (cancelled) return;

        setStatus(json.status);
        setSteps(json.status.steps);
        setMatchCount(json.matched.length);
        setLiveMatches(json.matched);

        if (json.status.phase === "failed") {
          setError(json.status.error ?? "Die Verarbeitung ist fehlgeschlagen.");
          setSelectedTender(null);
          setSession(null);
          setState("setup");
          return;
        }

        if (json.status.phase === "completed") {
          setData({
            company: json.company,
            extracted: session.extracted,
            matched: json.matched,
          });
          setSession(null);
          setState("results");
          return;
        }

        timer = window.setTimeout(poll, 1500);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Fehler bei der Statusabfrage.");
        setSelectedTender(null);
        setSession(null);
        setState("setup");
      }
    };

    void poll();

    return () => {
      cancelled = true;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    };
  }, [session, state]);

  useEffect(() => {
    const pendingUrl = window.sessionStorage.getItem("tenderhunter:pending-preview-url") ?? window.sessionStorage.getItem("tenderhunter:pending-discovery-url");
    if (pendingUrl && authSession?.user) {
      setUrl(pendingUrl);
      window.sessionStorage.removeItem("tenderhunter:pending-preview-url");
      window.sessionStorage.removeItem("tenderhunter:pending-discovery-url");
    }
  }, [authSession?.user]);

  useEffect(() => {
    if (!previewId) return;
    let cancelled = false;
    let timer: number | null = null;
    let delay = 1200;
    const startedAt = Date.now();
    const poll = async () => {
      try {
        const response = await fetch(`/api/discover/preview/${previewId}`, { cache: "no-store" });
        const payload = await response.json() as PreviewResponse & { error?: string };
        if (!response.ok) throw new Error(payload.error ?? "Vorschau konnte nicht geladen werden.");
        if (cancelled) return;
        setPreview(payload.preview);
        if (["completed", "failed", "expired"].includes(payload.preview.status)) {
          setPreviewBusy(false);
          return;
        }
        if (Date.now() - startedAt > 90_000) throw new Error("Die Vorschau dauert zu lange. Bitte später erneut versuchen.");
        timer = window.setTimeout(poll, delay);
        delay = Math.min(5000, delay * 1.5);
      } catch (cause) {
        if (!cancelled) {
          setPreviewBusy(false);
          setError(cause instanceof Error ? cause.message : "Vorschau konnte nicht geladen werden.");
        }
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [previewId]);

  useEffect(() => {
    if (!selectedTender) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelectedTender(null);
      }
    };

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKeyDown);

    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [selectedTender]);

  const startAnalysis = useCallback(
    async (inputUrl: string) => {
      if (busy) return;
      if (!inputUrl) return;

      if (!/^https?:\/\//i.test(inputUrl)) {
        inputUrl = `https://${inputUrl}`;
      }

      setBusy(true);
      setError(null);
      setState("discover");
      setMatchCount(0);
      setData(null);
      setSession(null);
      setLiveMatches([]);
      setStatus(null);
      setSelectedTender(null);
      setCurrentPage(1);
      setFollowStates({});
      setFollowErrors({});
      setShowPremiumGate(false);
      setSteps(buildSteps({ scrape: "active" }));

      try {
        const res = await fetch("/api/discover", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: inputUrl }),
        });
        const json = (await res.json()) as DiscoverStartResponse;
        if (!res.ok) {
          if (res.status === 402) {
            setShowPremiumGate(true);
            setState("setup");
            return;
          }
          throw new Error(json.error ?? "Fehler bei der Analyse.");
        }

        setMatchCount(json.matched.length);
        setLiveMatches(json.matched);
        setSession({
          company: json.company,
          extracted: json.extracted,
          sessionStartedAt: json.sessionStartedAt,
          discoveryId: json.discoveryId,
          cached: json.cached,
        });

        if (json.cached) {
          setSteps(buildSteps({ scrape: "done", profile: "done", crawl: "done", score: "done" }));
          setStatus({
            phase: "completed",
            error: null,
            summary: {
              matchCount: json.matched.length,
              pendingJobs: 0,
              runningJobs: 0,
              failedJobs: 0,
            },
            queueLanes: [],
            steps: buildSteps({ scrape: "done", profile: "done", crawl: "done", score: "done" }),
          });
          setData({
            company: json.company,
            extracted: json.extracted,
            matched: json.matched,
          });
          setState("results");
        } else {
          setSteps(buildSteps({ scrape: "done", profile: "done", crawl: "active" }));
          setStatus({
            phase: "processing",
            error: null,
            summary: {
              matchCount: json.matched.length,
              pendingJobs: 0,
              runningJobs: 0,
              failedJobs: 0,
            },
            queueLanes: [],
            steps: buildSteps({ scrape: "done", profile: "done", crawl: "active" }),
          });
        }
      } catch (err) {
        setState("setup");
        setError(err instanceof Error ? err.message : "Fehler bei der Analyse.");
      } finally {
        setBusy(false);
      }
    },
    [busy],
  );

  const startPreview = useCallback(async (inputUrl: string) => {
    if (previewBusy || !inputUrl.trim()) return;
    const normalized = /^https?:\/\//i.test(inputUrl.trim()) ? inputUrl.trim() : `https://${inputUrl.trim()}`;
    setPreviewBusy(true);
    setPreview(null);
    setPreviewId(null);
    setError(null);
    try {
      const response = await fetch("/api/discover/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: normalized }),
      });
      const payload = await response.json() as { previewId?: string; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Kostenlose Vorschau konnte nicht gestartet werden.");
      if (!payload.previewId) throw new Error("Vorschau-ID fehlt.");
      setPreviewId(payload.previewId);
    } catch (cause) {
      setPreviewBusy(false);
      setError(cause instanceof Error ? cause.message : "Kostenlose Vorschau konnte nicht gestartet werden.");
    }
  }, [previewBusy]);

  const handleSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      const trimmed = url.trim();
      if (!trimmed) return;
      if (!authSession?.user) {
        window.sessionStorage.setItem("tenderhunter:pending-preview-url", trimmed);
        openAuth("login");
        return;
      }
      setUrl(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
      await startPreview(trimmed);
    },
    [url, startPreview, openAuth, authSession?.user],
  );

  const handleRestart = useCallback(() => {
    setState("setup");
    setData(null);
    setMatchCount(0);
    setUrl("");
    setError(null);
    setSession(null);
    setLiveMatches([]);
    setStatus(null);
    setSelectedTender(null);
    setExportingFormat(null);
    setCurrentPage(1);
      setFollowStates({});
    setFollowErrors({});
    setShowPremiumGate(false);
    setPreviewId(null);
    setPreview(null);
    setPreviewBusy(false);
    setSteps(buildSteps());
  }, []);

  const handleResetFilters = useCallback(() => {
    setSearch("");
    setSourceFilter("all");
    setSortKey("winProbability");
    setStatusFilter("all");
    setFitFilter("all");
    setPageSize(PAGE_SIZE_OPTIONS[0]);
    setCurrentPage(1);
  }, []);

  const handlePursueTender = useCallback(
    async (tender: MatchedTender) => {
      if (activeCompanyId === null) {
        return;
      }

      setFollowStates((current) => ({ ...current, [tender.id]: "saving" }));
      setFollowErrors((current) => {
        const next = { ...current };
        delete next[tender.id];
        return next;
      });

      try {
        const res = await fetch("/api/tracked-tenders", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            tender_id: tender.id,
            company_id: activeCompanyId,
            status: "tracked",
            metadata: {
              source: tender.source,
              title: tender.title,
              url: tender.url,
              fit: tender.fit,
              win_probability: tender.winProbability,
            },
          }),
        });

        const json = (await res.json().catch(() => null)) as { error?: string } | null;
        if (!res.ok) {
          throw new Error(json?.error ?? "Verfolgung konnte nicht gespeichert werden.");
        }

        setFollowStates((current) => ({ ...current, [tender.id]: "done" }));
        window.localStorage.setItem("tenderhunter:hasTrackedTenders", "true");
        window.dispatchEvent(new CustomEvent("tenderhunter:tracked"));
      } catch (err) {
        setFollowStates((current) => ({ ...current, [tender.id]: "error" }));
        setFollowErrors((current) => ({
          ...current,
          [tender.id]: err instanceof Error ? err.message : "Tracking konnte nicht gespeichert werden.",
        }));
      }
    },
    [activeCompanyId],
  );

  const handleBidPackCreated = useCallback(() => {
    window.localStorage.setItem("tenderhunter:hasTrackedTenders", "true");
    window.dispatchEvent(new CustomEvent("tenderhunter:tracked"));
  }, []);

  const ensurePremiumAccess = useCallback(async (): Promise<boolean> => {
    try {
      const response = await fetch("/api/billing/status", { cache: "no-store" });
      const status = response.ok ? await response.json() as { active?: boolean } : null;
      if (status?.active === true) return true;
    } catch {
      // Show the same upgrade path for unavailable billing status and inactive access.
    }
    setShowPremiumGate(true);
    return false;
  }, []);

  const handleExportCsv = useCallback(async () => {
    if (!data || filteredResultTenders.length === 0) return;
    if (!(await ensurePremiumAccess())) return;

    setError(null);
    const rows = [
      [
        "Titel",
        "Quelle",
        "URL",
        "Passung",
        "Gewinnchance",
        "Anforderungsdeckung",
        "Aufwand",
        "Stopp",
        "Kurzbewertung",
        "Nächste Schritte",
        "Fehlende Unterlagen",
      ].join(";"),
      ...filteredResultTenders.map((tender) =>
        [
          tender.title,
          tender.source,
          tender.url ?? "",
          `${tender.fit}%`,
          `${tender.winProbability}%`,
          `${tender.requirementCoverage}%`,
          `${tender.effort}%`,
          tender.killSwitch ? "Ja" : "Nein",
          tender.explanation ?? "",
          tender.actions.join(" | "),
          tender.missingItems.join(" | "),
        ]
          .map((value) => escapeCsv(value))
          .join(";"),
      ),
    ].join("\n");

    downloadBlob(new Blob([`\ufeff${rows}`], { type: "text/csv;charset=utf-8;" }), `${slugifyFilename(data.company.name)}-ausschreibungen.csv`);
  }, [data, ensurePremiumAccess, filteredResultTenders]);

  const handleExportPdf = useCallback(async () => {
    if (!data || filteredResultTenders.length === 0) return;
    if (!(await ensurePremiumAccess())) return;

    setExportingFormat("pdf");
    setError(null);

    try {
      const { jsPDF } = await import("jspdf/dist/jspdf.es.min.js");
      const doc = new jsPDF({ unit: "pt", format: "a4" });
      const pageWidth = doc.internal.pageSize.getWidth();
      const pageHeight = doc.internal.pageSize.getHeight();
      const margin = 42;
      const contentWidth = pageWidth - margin * 2;
      let y = margin;

      const ensureSpace = (needed = 18) => {
        if (y + needed <= pageHeight - margin) return;
        doc.addPage();
        y = margin;
      };

      const writeParagraph = (text: string, fontSize = 11, lineHeight = 15, color: [number, number, number] = [34, 34, 34]) => {
        const lines = doc.splitTextToSize(text || "-", contentWidth) as string[];
        ensureSpace(lines.length * lineHeight + 4);
        doc.setFontSize(fontSize);
        doc.setTextColor(...color);
        doc.text(lines, margin, y);
        y += lines.length * lineHeight;
      };

      const addSpacer = (size = 12) => {
        ensureSpace(size);
        y += size;
      };

      doc.setFontSize(20);
      doc.setTextColor(24, 24, 27);
      doc.text("Tenderhunter Export", margin, y);
      y += 24;
      writeParagraph(`Unternehmen: ${data.company.name}`, 12, 16, [70, 70, 74]);
      writeParagraph(`Exportierte Treffer: ${filteredResultTenders.length}`, 12, 16, [70, 70, 74]);
      if (data.extracted.description) {
        addSpacer(10);
        writeParagraph(data.extracted.description, 11, 15, [55, 65, 81]);
      }
      addSpacer(12);

      filteredResultTenders.forEach((tender, index) => {
        ensureSpace(120);
        doc.setDrawColor(225, 228, 233);
        doc.line(margin, y, pageWidth - margin, y);
        y += 16;

        writeParagraph(`${index + 1}. ${tender.title || `Ausschreibung #${tender.id}`}`, 13, 17, [24, 24, 27]);
        writeParagraph(`Quelle: ${tender.source}`, 10, 14, [90, 98, 111]);
        if (tender.url) {
          writeParagraph(`URL: ${tender.url}`, 10, 14, [90, 98, 111]);
        }

        addSpacer(4);
        writeParagraph(
          `Passung ${tender.fit}% | Gewinnchance ${tender.winProbability}% | Anforderungsdeckung ${tender.requirementCoverage}% | Aufwand ${tender.effort}% | Stopp ${tender.killSwitch ? "Ja" : "Nein"}`,
          11,
          15,
        );

        addSpacer(4);
        writeParagraph(`Kurzbewertung: ${tender.explanation ?? "Noch keine Begründung verfügbar."}`, 11, 15);

        if (tender.actions.length > 0) {
          addSpacer(4);
          writeParagraph(`Nächste Schritte: ${tender.actions.join(" | ")}`, 11, 15);
        }

        if (tender.missingItems.length > 0) {
          addSpacer(4);
          writeParagraph(`Fehlende Unterlagen: ${tender.missingItems.join(" | ")}`, 11, 15);
        }

        if (tender.details) {
          addSpacer(4);
          writeParagraph(
            `Bewertungsfaktoren: Domänenfit ${tender.details.domainMatch}%, Deckung ${tender.details.requirementCoverage}%, Region ${tender.details.regionMatch}%, Größe ${tender.details.sizeMatch}%, Komplexität ${tender.details.complexity}%`,
            11,
            15,
          );
        }

        addSpacer(10);
      });

      doc.save(`${slugifyFilename(data.company.name)}-ausschreibungen.pdf`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "PDF-Export fehlgeschlagen.");
    } finally {
      setExportingFormat(null);
    }
  }, [data, ensurePremiumAccess, filteredResultTenders]);

  if (state === "setup") {
    return (
      <Box sx={{ display: "flex", flexDirection: "column", gap: { xs: 3, md: 4 }, pb: { xs: 2, md: 4 } }}>
        {showPremiumGate && (
          <PaywallPanel
            feature="KI-Analyse"
            title="Ihre Entscheidungshilfe freischalten"
            description="Die Ausschreibungssuche bleibt offen. Billing schaltet KI-Analyse, Matching, Exporte und weitere Arbeitsaktionen frei."
          />
        )}

        <Box component="header" sx={{ maxWidth: "72ch" }}>
          <Typography
            component="h1"
            sx={{
              fontWeight: 600,
              letterSpacing: "-0.025em",
              fontSize: { xs: "1.875rem", sm: "2.125rem" },
              lineHeight: 1.15
            }}>
            Unternehmensprofil analysieren
          </Typography>
          <Typography
            variant="body1"
            sx={{
              color: "text.secondary",
              mt: 1.25,
              fontSize: { xs: "0.95rem", sm: "1rem" },
              lineHeight: 1.6
            }}>
            Geben Sie Ihre Unternehmenswebsite ein oder wählen Sie ein bestehendes Profil aus. Tenderhunter analysiert Ihre Leistungen und findet passende Ausschreibungen.
          </Typography>
        </Box>

        <Box
          sx={{
            display: "grid",
            gridTemplateColumns: "1fr",
            "@media (min-width: 1350px)": {
              gridTemplateColumns: "minmax(0, 1.2fr) minmax(24rem, 0.85fr)",
            },
            gap: { xs: 3, lg: 3 },
            alignItems: "stretch",
          }}
        >
          <Paper component="section" aria-labelledby="website-analysis-title" variant="outlined" sx={{ height: "100%", p: { xs: 2, sm: 3 }, borderRadius: 2 }}>
            <Typography
              id="website-analysis-title"
              component="h2"
              tabIndex={-1}
              sx={{
                fontWeight: 600,
                fontSize: { xs: "1.25rem", lg: "1.2rem" },
                lineHeight: 1.3,

                "&:focus-visible": {
                  outline: "3px solid",
                  outlineColor: "primary.main",
                  outlineOffset: 4,
                  borderRadius: 1,
                }
              }}>
              Website analysieren
            </Typography>
            <Typography
              variant="body2"
              sx={{
                color: "text.secondary",
                mt: 0.75,
                maxWidth: "62ch",
                lineHeight: 1.55
              }}>
              Starten Sie mit einer kostenlosen Vorschau der drei passendsten Ausschreibungen für Ihr Unternehmen.
            </Typography>

            <Box component="form" onSubmit={handleSubmit} aria-busy={busy || previewBusy} sx={{ mt: 2.75 }}>
              <Box sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", sm: "minmax(0, 1fr) auto" }, gap: 1.5, alignItems: "stretch" }}>
                <TextField
                  id="company-url"
                  label="Ihre Unternehmenswebsite"
                  type="text"
                  inputMode="url"
                  required
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  placeholder="https://www.ihr-unternehmen.de"
                  disabled={busy}
                  fullWidth
                  size="medium"
                  slotProps={{ inputLabel: { shrink: true } }}
                  sx={{
                    "& .MuiOutlinedInput-root": {
                      minHeight: 52,
                      fontSize: "1rem",
                    },
                  }}
                />
                <Button
                  type="submit"
                  variant="contained"
                  disabled={busy || previewBusy || !url.trim()}
                  startIcon={<Rocket size={18} aria-hidden="true" />}
                  sx={{
                    minWidth: { sm: 246 },
                    minHeight: 52,
                    px: 2.25,
                    fontWeight: 700,
                    whiteSpace: "nowrap",
                    "&.Mui-disabled": {
                      bgcolor: "primary.main",
                      color: "primary.contrastText",
                      opacity: 0.44,
                    },
                  }}
                >
                  Kostenlose Top-3-Vorschau
                </Button>
              </Box>
              <Button
                type="button"
                variant="text"
                disabled={busy || previewBusy}
                onClick={() => {
                  const trimmed = url.trim();
                  if (!trimmed) {
                    document.getElementById("company-url")?.focus();
                    return;
                  }
                  if (!authSession?.user) {
                    window.sessionStorage.setItem("tenderhunter:pending-discovery-url", trimmed);
                    openAuth("login");
                    return;
                  }
                  void startAnalysis(trimmed);
                }}
                sx={{
                  mt: 1,
                  px: 0,
                  minHeight: 32,
                  fontSize: "0.875rem",
                  fontWeight: 600,
                  color: "primary.dark",
                  textDecoration: "underline",
                  textUnderlineOffset: "3px",
                  "&:hover": { bgcolor: "transparent", color: "primary.main", textDecoration: "underline" },
                  "&.Mui-disabled": { color: "text.disabled" },
                }}
              >
                Vollständiges Unternehmensprofil analysieren
              </Button>
            </Box>

            <Box sx={{ mt: 2.75, p: 1.5, border: 1, borderColor: "divider", borderRadius: 2, bgcolor: "background.default" }}>
              <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1 }}>
                <Box sx={{ width: 24, height: 24, borderRadius: "50%", display: "grid", placeItems: "center", flexShrink: 0, bgcolor: "primary.light", color: "primary.dark" }}>
                  <Check size={14} aria-hidden="true" />
                </Box>
                <Box sx={{ minWidth: 0, flex: 1 }}>
                  <Typography variant="body2" sx={{ fontWeight: 600, lineHeight: 1.5 }}>
                    Wir lesen ausschließlich öffentlich erreichbare Inhalte und nehmen keine Änderungen an Ihrer Website vor.
                  </Typography>
                  <Accordion disableGutters elevation={0} sx={{ bgcolor: "transparent", "&::before": { display: "none" } }}>
                    <AccordionSummary expandIcon={<ChevronDown size={16} aria-hidden="true" />} sx={{ minHeight: 30, px: 0, "& .MuiAccordionSummary-content": { my: 0.5 } }}>
                      <Typography
                        variant="body2"
                        sx={{
                          color: "primary.dark",
                          fontWeight: 600,
                          fontSize: "0.8125rem"
                        }}>
                        Details anzeigen
                      </Typography>
                    </AccordionSummary>
                    <AccordionDetails sx={{ px: 0, pt: 0, pb: 0.25 }}>
                      <Typography
                        variant="body2"
                        sx={{
                          color: "text.secondary",
                          display: "block",
                          fontSize: "0.8125rem",
                          lineHeight: 1.6
                        }}>
                        Wir greifen ohne Login und ausschließlich lesend auf die angegebene Website zu. Wir senden keine Formulare ab und verändern keine Inhalte. Ein Textauszug wird durch einen externen KI-Dienst verarbeitet; daraus abgeleitete Unternehmensprofil- und Matching-Daten werden gespeichert.
                      </Typography>
                    </AccordionDetails>
                  </Accordion>
                </Box>
              </Box>
            </Box>
          </Paper>

          {authSession?.user ? (
            <CompanySelector
              onSelect={(company) => {
                if (company.websiteUrl) {
                  setUrl(company.websiteUrl);
                  void startPreview(company.websiteUrl);
                }
              }}
              onNewAnalysis={() => {
                const input = document.getElementById("company-url") as HTMLInputElement | null;
                input?.focus();
              }}
              activeCompanyId={activeCompanyId}
            />
          ) : (
            <Paper component="section" aria-labelledby="existing-profile-title" variant="outlined" sx={{ height: "100%", p: { xs: 2, sm: 3 }, borderRadius: 2 }}>
              <Typography
                id="existing-profile-title"
                component="h2"
                sx={{
                  fontWeight: 600,
                  fontSize: { xs: "1.25rem", lg: "1.05rem" },
                  lineHeight: 1.3,
                  letterSpacing: "-0.01em",
                  whiteSpace: { lg: "nowrap" }
                }}>
                Vorhandenes Unternehmensprofil auswählen
              </Typography>
              <Typography
                variant="body2"
                sx={{
                  color: "text.secondary",
                  mt: 0.75,
                  lineHeight: 1.55
                }}>
                Melden Sie sich an, um ein gespeichertes Profil für die Vorschau zu verwenden.
              </Typography>
            </Paper>
          )}
        </Box>

        <Box aria-live="polite">
          {error ? <Alert severity="error">{error}</Alert> : null}
          {previewBusy ? <Box role="status" sx={{ display: "flex", alignItems: "center", minHeight: 44, px: 1.5, border: 1, borderColor: "divider", borderRadius: 2, bgcolor: "background.paper" }}><Typography variant="body2">Wir prüfen Ihre Website und berechnen die drei stärksten Treffer.</Typography></Box> : null}
          {preview && preview.status === "failed" ? <Alert severity="error">Die Vorschau konnte nicht erstellt werden. Bitte prüfen Sie die Website-URL und versuchen Sie es erneut.</Alert> : null}
          {preview && preview.status === "expired" ? <Alert severity="info">Diese Vorschau ist abgelaufen. Starten Sie eine neue Prüfung für aktuelle Treffer.</Alert> : null}
          {preview?.status === "completed" ? (
            <Paper component="section" aria-labelledby="preview-title" variant="outlined" sx={{ p: { xs: 2, sm: 2.5 }, borderRadius: 2 }}>
              <Typography
                id="preview-title"
                component="h2"
                sx={{
                  fontWeight: 600,
                  fontSize: "1.125rem"
                }}>Ihre kostenlose Top-3-Vorschau</Typography>
              <Typography
                variant="body2"
                sx={{
                  color: "text.secondary",
                  mt: 0.5
                }}>
                {preview.company?.name ?? "Unternehmen"}{preview.company?.industry ? ` · ${preview.company.industry}` : ""}
              </Typography>
              {preview.company?.capabilities?.length ? <Typography
                variant="caption"
                sx={{
                  color: "text.secondary",
                  display: "block",
                  mt: 1
                }}>Erkannt: {preview.company.capabilities.slice(0, 5).join(", ")}</Typography> : null}
              <Box sx={{ mt: 2, border: 1, borderColor: "divider", borderRadius: 2, overflow: "hidden" }}>
                {preview.matches.length === 0 ? <Typography
                  variant="body2"
                  sx={{
                    color: "text.secondary",
                    p: 1.5
                  }}>Aktuell wurde kein belastbarer Treffer erkannt.</Typography> : preview.matches.slice(0, 3).map((match, index) => (
                  <Box key={match.tenderId} sx={{ p: 1.5, borderBottom: index < Math.min(preview.matches.length, 3) - 1 ? 1 : 0, borderColor: "divider" }}>
                    <Typography variant="subtitle2" sx={{
                      fontWeight: 600
                    }}>{match.rank}. {match.title}</Typography>
                    <Typography variant="caption" sx={{
                      color: "text.secondary"
                    }}>{match.source} · Passung {match.fit}%{match.deadlineAt ? ` · Frist ${new Date(match.deadlineAt).toLocaleDateString("de-DE")}` : ""}</Typography>
                    <Typography variant="body2" sx={{ mt: 0.5 }}>{match.reason}</Typography>
                  </Box>
                ))}
              </Box>
              <Button variant="contained" onClick={() => setShowPremiumGate(true)} sx={{ mt: 2 }}>Alle Treffer und Bid Packs freischalten</Button>
            </Paper>
          ) : null}
        </Box>

        <Box component="section" aria-labelledby="analysis-process-title" sx={{ pt: { xs: 2.5, md: 3 }, borderTop: 1, borderColor: "divider" }}>
          <Typography
            id="analysis-process-title"
            component="h2"
            variant="subtitle2"
            sx={{
              color: "text.primary",
              fontWeight: 700
            }}>
            Was nach der Eingabe passiert
          </Typography>
          <Box component="ol" sx={{ display: "grid", gridTemplateColumns: { xs: "1fr", sm: "repeat(3, minmax(0, 1fr))" }, gap: { xs: 1.5, sm: 2.5 }, listStyle: "none", m: 0, mt: 1.25, p: 0 }}>
            {[
              ["Website-Inhalte lesen", "Öffentlich erreichbare Inhalte werden ausschließlich lesend erfasst."],
              ["Unternehmensprofil erstellen", "Leistungen und relevante Merkmale werden strukturiert zusammengefasst."],
              ["Passende Ausschreibungen ermitteln", "Tenderhunter vergleicht Ihr Profil mit verfügbaren Ausschreibungen."],
            ].map(([title, description], index) => (
              <Box component="li" key={title} sx={{ display: "grid", gridTemplateColumns: "28px minmax(0, 1fr)", gap: 1.25, alignItems: "start" }}>
                <Box sx={{ width: 28, height: 28, borderRadius: "50%", display: "grid", placeItems: "center", bgcolor: "primary.light", border: "1px solid", borderColor: "primary.light", color: "primary.dark", fontSize: "0.75rem", fontWeight: 700 }}>
                  {index + 1}
                </Box>
                <Box>
                  <Typography variant="body2" sx={{
                    fontWeight: 700
                  }}>{title}</Typography>
                  <Typography
                    variant="body2"
                    sx={{
                      color: "text.secondary",
                      display: "block",
                      mt: 0.25,
                      fontSize: "0.8125rem",
                      lineHeight: 1.5
                    }}>{description}</Typography>
                </Box>
              </Box>
            ))}
          </Box>
        </Box>
      </Box>
    );
  }

  if (state === "discover") {
    return (
      <>
        <Box sx={{ display: "flex", flexDirection: "column", gap: 3 }}>
          <Box
            sx={{
              display: "grid",
              gap: 3,
              gridTemplateColumns: { xs: "1fr", lg: "minmax(0, 1.05fr) minmax(0, 0.95fr)" },
            }}
          >
            <Paper variant="outlined" sx={{ p: { xs: 2, sm: 2.5 }, borderRadius: 2 }}>
              <Box sx={{ display: "flex", alignItems: "center", gap: 2, mb: 2 }}>
                <Box sx={{ position: "relative", width: 64, height: 64, flexShrink: 0 }}>
                  <Box
                    sx={{
                      position: "absolute",
                      inset: 0,
                      borderRadius: "50%",
                      border: "2px solid",
                      borderColor: "divider",
                    }}
                  />
                  <Box
                    sx={{
                      position: "absolute",
                      inset: 0,
                      borderRadius: "50%",
                      border: "2px solid transparent",
                      borderTopColor: "primary.main",
                      animation: "spin 1.4s linear infinite",
                      "@media (prefers-reduced-motion: reduce)": {
                        animation: "none",
                      },
                      "@keyframes spin": {
                        "0%": { transform: "rotate(0deg)" },
                        "100%": { transform: "rotate(360deg)" },
                      },
                    }}
                  />
                  <Box
                    sx={{
                      position: "absolute",
                      inset: 12,
                      borderRadius: "50%",
                      bgcolor: "primary.main",
                      opacity: 0.08,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      color: "primary.main",
                    }}
                  >
                    <Radar size={20} aria-hidden="true" />
                  </Box>
                </Box>
                <Box>
                  <Typography
                    variant="caption"
                    sx={{
                      fontWeight: 600,
                      textTransform: "uppercase",
                      letterSpacing: "0.05em",
                      color: "text.secondary"
                    }}>
                    Pipeline
                  </Typography>
                  <Typography
                    variant="h6"
                    component="p"
                    sx={{
                      fontWeight: 600,
                      mt: 0.5,
                      color: "text.primary"
                    }}>
                    Analyse läuft
                  </Typography>
                  <Typography
                    variant="body2"
                    sx={{
                      color: "text.secondary",
                      mt: 0.5
                    }}>
                    Treffer werden angezeigt, sobald sie berechnet sind.
                  </Typography>
                </Box>
              </Box>

              {session ? (
                <Paper sx={{ mb: 2, borderRadius: 2, bgcolor: "background.default", p: 1.5 }} elevation={0}>
                  <Typography
                    variant="caption"
                    sx={{
                      fontWeight: 600,
                      textTransform: "uppercase",
                      letterSpacing: "0.05em",
                      color: "text.secondary"
                    }}>
                    Unternehmen
                  </Typography>
                  <Typography
                    variant="h6"
                    component="p"
                    sx={{
                      fontWeight: 600,
                      mt: 1,
                      color: "text.primary"
                    }}>
                    {session.company.name}
                  </Typography>
                  {session.extracted.description ? (
                    <Typography
                      variant="body2"
                      sx={{
                        color: "text.secondary",
                        mt: 1,
                        lineHeight: 1.5,
                        fontSize: "0.9375rem"
                      }}>
                       {session.extracted.description}
                     </Typography>
                  ) : null}
                </Paper>
              ) : null}

              <Box sx={{ display: "flex", flexDirection: "column", gap: 1.5, mb: 3 }}>
                {steps.map((step, index) => (
                  <Box key={step.key} sx={{ display: "flex", alignItems: "center", gap: 1.5 }}>
                    <Box
                      sx={{
                        width: 24,
                        height: 24,
                        borderRadius: "50%",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                        fontSize: "0.75rem",
                        fontWeight: 700,
                        transition: (theme) => theme.transitions.create(["background-color", "color", "border-color"], { duration: theme.transitions.duration.short }),
                        ...(step.status === "done"
                          ? { bgcolor: "primary.main", color: "primary.contrastText" }
                          : step.status === "active"
                            ? { bgcolor: "primary.light", color: "primary.main", border: "1px solid", borderColor: "primary.light" }
                            : { bgcolor: "background.default", color: "text.secondary" }),
                      }}
                    >
                      {step.status === "done" ? <Check size={14} /> : index + 1}
                    </Box>
                    <Typography
                      variant="body2"
                      sx={{
                        transition: (theme) => theme.transitions.create("color", { duration: theme.transitions.duration.short }),
                        fontWeight: step.status === "pending" ? 400 : 500,
                        color: step.status === "pending" ? "text.secondary" : "text.primary",
                      }}
                    >
                      {step.label}
                    </Typography>
                  </Box>
                ))}
              </Box>

              <Box
                sx={{
                  display: "grid",
                  gap: 1.5,
                  gridTemplateColumns: { xs: "1fr", sm: "repeat(3, 1fr)" },
                  mb: 3,
                }}
              >
                <SummaryCard label="Treffer" value={matchCount} detail="bereits sichtbar" />
                <SummaryCard label="Offene Aufgaben" value={status?.summary.pendingJobs ?? 0} detail="warten auf Verarbeitung" />
                <SummaryCard label="In Arbeit" value={status?.summary.runningJobs ?? 0} detail="werden gerade verarbeitet" />
              </Box>

              <Box>
                <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", mb: 1.5 }}>
                  <Typography
                    variant="caption"
                    sx={{
                      fontWeight: 600,
                      textTransform: "uppercase",
                      letterSpacing: "0.05em",
                      color: "text.secondary"
                    }}>
                    Verarbeitung
                  </Typography>
                  {status?.summary.failedJobs ? (
                    <Chip label={`${status.summary.failedJobs} Fehler`} size="small" color="error" sx={{ fontWeight: 700 }} />
                  ) : null}
                </Box>
                <QueueLaneList lanes={status?.queueLanes ?? []} />
              </Box>
            </Paper>

            <Paper variant="outlined" sx={{ p: { xs: 2, sm: 2.5 }, borderRadius: 2 }}>
              <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 2, mb: 2 }}>
                <Box>
                  <Typography
                    variant="caption"
                    sx={{
                      fontWeight: 600,
                      textTransform: "uppercase",
                      letterSpacing: "0.05em",
                      color: "text.secondary"
                    }}>
                    Zwischenergebnisse
                  </Typography>
                  <Typography
                    variant="h6"
                    component="p"
                    sx={{
                      fontWeight: 600,
                      mt: 0.5,
                      color: "text.primary"
                    }}>
                    Live-Treffer
                  </Typography>
                </Box>
                {liveMatches.length > 0 ? (
                  <Chip label={`${liveMatches.length} sichtbar`} size="small" color="primary" sx={{ fontWeight: 700 }} />
                ) : null}
              </Box>

              {liveMatches.length === 0 ? (
                <Box
                  sx={{
                    minHeight: 280,
                    borderRadius: 2,
                    border: "1px dashed",
                    borderColor: "divider",
                    bgcolor: "background.default",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    px: 3,
                    textAlign: "center",
                  }}
                >
                  <Box>
                    <Typography
                      variant="body2"
                      sx={{
                        fontWeight: 500,
                        color: "text.primary"
                      }}>
                      Noch keine Treffer sichtbar
                    </Typography>
                    <Typography
                      variant="body2"
                      sx={{
                        color: "text.secondary",
                        mt: 0.5
                      }}>
                      Sobald Bewertungsergebnisse vorliegen, erscheinen sie hier sofort.
                    </Typography>
                  </Box>
                </Box>
              ) : (
                <Box
                  sx={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 1.5,
                    maxHeight: 560,
                    overflowY: "auto",
                    pr: 0.5,
                  }}
                >
                  {liveMatches.slice(0, 6).map((tender, index) => (
                    <MatchCard key={tender.id} tender={tender} index={index} live onOpenDetails={setSelectedTender} />
                  ))}
                </Box>
              )}
            </Paper>
          </Box>

          {session ? (
            <Box
              sx={{
                display: "grid",
                gap: 2,
                gridTemplateColumns: { xs: "1fr", lg: "repeat(3, 1fr)" },
              }}
            >
              <Paper variant="outlined" sx={{ p: 1.5, borderRadius: 2 }}>
                <Typography
                  variant="caption"
                  sx={{
                    fontWeight: 600,
                    textTransform: "uppercase",
                    letterSpacing: "0.05em",
                    color: "text.secondary",
                    mb: 1,
                    display: "block"
                  }}>
                  Leistungen
                </Typography>
                <TagList items={session.extracted.capabilities} emptyLabel="Keine Leistungen erkannt." />
              </Paper>
              {session.extracted.regions && session.extracted.regions.length > 0 && (
                <Paper variant="outlined" sx={{ p: 1.5, borderRadius: 2 }}>
                  <Typography
                    variant="caption"
                    sx={{
                      fontWeight: 600,
                      textTransform: "uppercase",
                      letterSpacing: "0.05em",
                      color: "text.secondary",
                      mb: 1,
                      display: "block"
                    }}>
                    Regionen
                  </Typography>
                  <TagList items={session.extracted.regions} emptyLabel="Keine Regionen erkannt." />
                </Paper>
              )}
              {session.extracted.certifications && session.extracted.certifications.length > 0 && (
                <Paper variant="outlined" sx={{ p: 1.5, borderRadius: 2 }}>
                  <Typography
                    variant="caption"
                    sx={{
                      fontWeight: 600,
                      textTransform: "uppercase",
                      letterSpacing: "0.05em",
                      color: "text.secondary",
                      mb: 1,
                      display: "block"
                    }}>
                    Nachweise
                  </Typography>
                  <TagList items={session.extracted.certifications} emptyLabel="Keine Nachweise erkannt." />
                  {session.extracted.team_size ? (
                    <Typography
                      variant="body2"
                      sx={{
                        color: "text.secondary",
                        mt: 2
                      }}>
                      Teamgröße: <Box
                      component="span"
                      sx={{
                        fontWeight: 600,
                        color: "text.primary"
                      }}>{session.extracted.team_size}</Box>
                    </Typography>
                  ) : null}
                </Paper>
              )}
            </Box>
          ) : null}
        </Box>

        {selectedTender ? (
          <TenderDetailDrawer
            tender={selectedTender}
            companyId={activeCompanyId}
            companyName={activeCompanyName}
           followState={followStates[selectedTender.id] ?? "idle"}
           followError={followErrors[selectedTender.id] ?? null}
           onFollow={handlePursueTender}
           onBidPackCreated={handleBidPackCreated}
           onClose={() => setSelectedTender(null)}
          />
        ) : null}
      </>
    );
  }

  if (!data) return null;

  const avgFit = resultTenders.length > 0 ? Math.round(resultTenders.reduce((sum, tender) => sum + tender.fit, 0) / resultTenders.length) : 0;
  const avgWinProbability = resultTenders.length > 0 ? Math.round(resultTenders.reduce((sum, tender) => sum + tender.winProbability, 0) / resultTenders.length) : 0;
  const topWinProbability = resultTenders.length > 0 ? Math.max(...resultTenders.map((tender) => tender.winProbability)) : 0;
  const stopCount = resultTenders.filter((tender) => tender.killSwitch).length;

  return (
    <>
      <Box sx={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <Box sx={{ display: "flex", flexDirection: { xs: "column", sm: "row" }, alignItems: { xs: "flex-start", sm: "flex-end" }, gap: 3 }}>
          <Box sx={{ flex: 1 }}>
            <Typography
              variant="caption"
              sx={{
                fontWeight: 600,
                textTransform: "uppercase",
                letterSpacing: "0.05em",
                color: "text.secondary",
                mb: 1,
                display: "block"
              }}>
              Gefunden
            </Typography>
            <Typography
              variant="h2"
              sx={{
                fontWeight: 600,
                letterSpacing: "-0.025em",
                lineHeight: 1,
                color: "text.primary"
              }}>
              <AnimatedCounter target={resultTenders.length} />
            </Typography>
            <Typography
              variant="body2"
              sx={{
                color: "text.secondary",
                mt: 0.75
              }}>
              passende Ausschreibungen
              {data.company.name ? ` für ${data.company.name}` : ""}
            </Typography>
          </Box>
          <Box sx={{ textAlign: { sm: "right" } }}>
            <Typography
              variant="caption"
              sx={{
                fontWeight: 600,
                textTransform: "uppercase",
                letterSpacing: "0.05em",
                color: "text.secondary",
                mb: 0.5,
                display: "block"
              }}>
              Durchschnittliche Passung
            </Typography>
            <Typography
              variant="h3"
              component="p"
              sx={{
                fontWeight: 600,
                letterSpacing: "-0.025em",
                lineHeight: 1,
                color: "text.primary"
              }}>
              <AnimatedCounter target={avgFit} />%
            </Typography>
          </Box>
        </Box>

        {error ? (
          <Alert severity="error">{error}</Alert>
        ) : null}
        {showPremiumGate && (
          <PaywallPanel
            feature="Exporte"
            title="Ergebnisse für Ihr Team mitnehmen"
            description="Exporte und weitere Arbeitsaktionen sind im aktiven Tarif enthalten. Ihre Treffer und Filter bleiben erhalten."
          />
        )}

        <Box
          sx={{
            display: "flex",
            flexDirection: "column",
            gap: 3,
          }}
        >
          <Box sx={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <Paper variant="outlined" sx={{ p: 1.5, borderRadius: 2 }}>
              <Typography
                variant="caption"
                sx={{
                  fontWeight: 600,
                  textTransform: "uppercase",
                  letterSpacing: "0.05em",
                  color: "text.secondary"
                }}>
                Unternehmen
              </Typography>
              <Box sx={{ display: "flex", alignItems: "center", gap: 2, mt: 1 }}>
                {data.extracted.logo_url && (
                  <Box
                    component="img"
                    src={data.extracted.logo_url}
                    alt={data.company.name}
                    sx={{
                      width: 48,
                      height: 48,
                      borderRadius: 2,
                      objectFit: "contain",
                      bgcolor: "background.paper",
                      border: "1px solid",
                      borderColor: "divider",
                      p: 0.5,
                    }}
                    onError={(e: React.SyntheticEvent<HTMLImageElement>) => {
                      (e.target as HTMLImageElement).style.display = "none";
                    }}
                  />
                )}
                <Box>
                  <Typography
                    variant="h6"
                    component="p"
                    sx={{
                      fontWeight: 600,
                      color: "text.primary"
                    }}>
                    {data.company.name}
                  </Typography>
                  {session?.cached && (
                    <Chip label="Gecacht" size="small" color="success" variant="outlined" sx={{ height: 20, fontSize: "0.65rem", mt: 0.5 }} />
                  )}
                </Box>
              </Box>
              {data.extracted.description ? (
                <Typography
                  variant="body2"
                  sx={{
                    color: "text.secondary",
                    mt: 1.5,
                    lineHeight: 1.5,
                    fontSize: "0.9375rem"
                  }}>
                  {data.extracted.description}
                </Typography>
              ) : null}
              {data.extracted.team_size ? (
                <Typography
                  variant="body2"
                  sx={{
                    color: "text.secondary",
                    mt: 2
                  }}>
                  Teamgröße: <Box
                  component="span"
                  sx={{
                    fontWeight: 600,
                    color: "text.primary"
                  }}>{data.extracted.team_size}</Box>
                </Typography>
              ) : null}
            </Paper>

            <Paper variant="outlined" sx={{ p: 1.5, borderRadius: 2 }}>
              <Typography
                variant="caption"
                sx={{
                  fontWeight: 600,
                  textTransform: "uppercase",
                  letterSpacing: "0.05em",
                  color: "text.secondary",
                  mb: 1,
                  display: "block"
                }}>
                Leistungen
              </Typography>
              <TagList items={data.extracted.capabilities} emptyLabel="Keine Leistungen erkannt." />
            </Paper>

            {data.extracted.regions && data.extracted.regions.length > 0 && (
              <Paper variant="outlined" sx={{ p: 1.5, borderRadius: 2 }}>
                <Typography
                  variant="caption"
                  sx={{
                    fontWeight: 600,
                    textTransform: "uppercase",
                    letterSpacing: "0.05em",
                    color: "text.secondary",
                    mb: 1,
                    display: "block"
                  }}>
                  Regionen
                </Typography>
                <TagList items={data.extracted.regions} emptyLabel="Keine Regionen erkannt." />
              </Paper>
            )}

            {data.extracted.certifications && data.extracted.certifications.length > 0 && (
              <Paper variant="outlined" sx={{ p: 1.5, borderRadius: 2 }}>
                <Typography
                  variant="caption"
                  sx={{
                    fontWeight: 600,
                    textTransform: "uppercase",
                    letterSpacing: "0.05em",
                    color: "text.secondary",
                    mb: 1,
                    display: "block"
                  }}>
                  Nachweise
                </Typography>
                <TagList items={data.extracted.certifications} emptyLabel="Keine Nachweise erkannt." />
              </Paper>
            )}
          </Box>

          <Box sx={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 2 }}>
              <Typography
                variant="caption"
                sx={{
                  fontWeight: 600,
                  textTransform: "uppercase",
                  letterSpacing: "0.05em",
                  color: "text.secondary"
                }}>
                Ergebnisse
              </Typography>
              <Button
                variant="text"
                size="small"
                onClick={handleRestart}
                sx={{ textTransform: "none", fontSize: "0.75rem", color: "text.secondary", "&:hover": { color: "text.primary" } }}
              >
                Neue Suche
              </Button>
            </Box>

            {resultTenders.length > 0 ? (
              <Paper variant="outlined" sx={{ p: 1.5, borderRadius: 2, display: "flex", flexDirection: "column", gap: 2 }}>
                <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                  <Box sx={{ color: "primary.main" }}>
                    <SlidersHorizontal size={16} />
                  </Box>
                  <Typography
                    variant="body2"
                    sx={{
                      fontWeight: 600,
                      color: "text.primary"
                    }}>
                    Sortierung, Filter und Export
                  </Typography>
                </Box>

                <Box
                  sx={{
                    display: "grid",
                    gap: 1.5,
                    gridTemplateColumns: { xs: "1fr", md: "repeat(2, 1fr)", xl: "repeat(6, 1fr)" },
                  }}
                >
                  <TextField
                    label="Suche"
                    type="search"
                    size="small"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="Titel, Quelle, Unterlagen"
                    fullWidth
                  />

                  <FormControl size="small" fullWidth>
                    <InputLabel id="sort-key-label">Sortieren nach</InputLabel>
                    <Select
                      labelId="sort-key-label"
                      value={sortKey}
                      label="Sortieren nach"
                      onChange={(event: SelectChangeEvent) => setSortKey(event.target.value as SortKey)}
                    >
                      <MenuItem value="winProbability">Beste Gewinnchance</MenuItem>
                      <MenuItem value="fit">Beste Passung</MenuItem>
                      <MenuItem value="coverage">Höchste Deckung</MenuItem>
                      <MenuItem value="effort">Niedrigster Aufwand</MenuItem>
                      <MenuItem value="title">Titel A-Z</MenuItem>
                    </Select>
                  </FormControl>

                  <FormControl size="small" fullWidth>
                    <InputLabel id="source-filter-label">Quelle</InputLabel>
                    <Select
                      labelId="source-filter-label"
                      value={sourceFilter}
                      label="Quelle"
                      onChange={(event: SelectChangeEvent) => setSourceFilter(event.target.value)}
                    >
                      <MenuItem value="all">Alle Quellen</MenuItem>
                      {sourceOptions.map((source) => (
                        <MenuItem key={source} value={source}>
                          {source}
                        </MenuItem>
                      ))}
                    </Select>
                  </FormControl>

                  <FormControl size="small" fullWidth>
                    <InputLabel id="status-filter-label">Status</InputLabel>
                    <Select
                      labelId="status-filter-label"
                      value={statusFilter}
                      label="Status"
                      onChange={(event: SelectChangeEvent) => setStatusFilter(event.target.value as StatusFilter)}
                    >
                      <MenuItem value="all">Alle Treffer</MenuItem>
                      <MenuItem value="ok">Nur OK</MenuItem>
                      <MenuItem value="stop">Nur Stopp</MenuItem>
                    </Select>
                  </FormControl>

                  <FormControl size="small" fullWidth>
                    <InputLabel id="fit-filter-label">Mindestpassung</InputLabel>
                    <Select
                      labelId="fit-filter-label"
                      value={fitFilter}
                      label="Mindestpassung"
                      onChange={(event: SelectChangeEvent) => setFitFilter(event.target.value as FitFilter)}
                    >
                      <MenuItem value="all">Keine Grenze</MenuItem>
                      <MenuItem value="50">Ab 50%</MenuItem>
                      <MenuItem value="75">Ab 75%</MenuItem>
                    </Select>
                  </FormControl>

                  <FormControl size="small" fullWidth>
                    <InputLabel id="page-size-label">Pro Seite</InputLabel>
                    <Select
                      labelId="page-size-label"
                      value={pageSize}
                      label="Pro Seite"
                      onChange={(event: SelectChangeEvent<number>) => setPageSize(Number(event.target.value) as PageSize)}
                    >
                      {PAGE_SIZE_OPTIONS.map((option) => (
                        <MenuItem key={option} value={option}>
                          {option} Treffer
                        </MenuItem>
                      ))}
                    </Select>
                  </FormControl>
                </Box>

                <Box sx={{ display: "flex", flexDirection: { xs: "column", sm: "row" }, alignItems: { sm: "center" }, justifyContent: "space-between", gap: 1.5 }}>
                  <Box>
                    <Typography variant="body2" sx={{
                      color: "text.secondary"
                    }}>
                      {filteredResultTenders.length} von {resultTenders.length} Treffern sichtbar. Export basiert auf der aktuellen Filterung.
                    </Typography>
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                        mt: 0.5,
                        display: "block"
                      }}>
                      Filter und Seitengröße werden lokal im Browser gespeichert.
                    </Typography>
                  </Box>

                  <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
                    <Button
                      variant="outlined"
                      size="small"
                      onClick={handleResetFilters}
                      sx={{ textTransform: "none", fontSize: "0.75rem", fontWeight: 600 }}
                    >
                      Filter zurücksetzen
                    </Button>
                    <Button
                      variant="outlined"
                      size="small"
                       onClick={() => void handleExportCsv()}
                      disabled={filteredResultTenders.length === 0 || exportingFormat !== null}
                      startIcon={<Download size={14} />}
                      sx={{ textTransform: "none", fontSize: "0.75rem", fontWeight: 600 }}
                    >
                      CSV exportieren
                    </Button>
                    <Button
                      variant="contained"
                      size="small"
                      onClick={() => void handleExportPdf()}
                      disabled={filteredResultTenders.length === 0 || exportingFormat !== null}
                      startIcon={<Download size={14} />}
                      sx={{ textTransform: "none", fontSize: "0.75rem", fontWeight: 600 }}
                    >
                      {exportingFormat === "pdf" ? "PDF wird erstellt" : "PDF exportieren"}
                    </Button>
                  </Box>
                </Box>
              </Paper>
            ) : null}

            {resultTenders.length === 0 ? (
              <Paper variant="outlined" sx={{ borderRadius: 2, py: 6, px: 3, textAlign: "center" }}>
                <Typography
                  variant="body2"
                  sx={{
                    fontWeight: 500,
                    color: "text.primary"
                  }}>
                  Keine Treffer
                </Typography>
                <Typography
                  variant="body2"
                  sx={{
                    color: "text.secondary",
                    mt: 0.5
                  }}>
                  Für dieses Profil wurden keine passenden Ausschreibungen gefunden.
                </Typography>
              </Paper>
            ) : filteredResultTenders.length === 0 ? (
              <Paper variant="outlined" sx={{ borderRadius: 2, py: 6, px: 3, textAlign: "center" }}>
                <Typography
                  variant="body2"
                  sx={{
                    fontWeight: 500,
                    color: "text.primary"
                  }}>
                  Keine Treffer für die aktuelle Filterung
                </Typography>
                <Typography
                  variant="body2"
                  sx={{
                    color: "text.secondary",
                    mt: 0.5
                  }}>
                  Passen Sie Suche, Quelle, Status oder Mindestpassung an.
                </Typography>
              </Paper>
            ) : (
              <Box sx={{ display: "flex", flexDirection: "column", gap: 1.5 }}>
                <PaginationControls
                  currentPage={safeCurrentPage}
                  totalPages={totalPages}
                  pageStart={pageStart}
                  pageEnd={pageEnd}
                  totalItems={filteredResultTenders.length}
                  onPageChange={setCurrentPage}
                />

                {paginatedResultTenders.map((tender, index) => (
                  <MatchCard key={tender.id} tender={tender} index={(safeCurrentPage - 1) * pageSize + index} onOpenDetails={setSelectedTender} />
                ))}

                <PaginationControls
                  currentPage={safeCurrentPage}
                  totalPages={totalPages}
                  pageStart={pageStart}
                  pageEnd={pageEnd}
                  totalItems={filteredResultTenders.length}
                  onPageChange={setCurrentPage}
                />
              </Box>
            )}
          </Box>
        </Box>
      </Box>

      {selectedTender ? (
        <TenderDetailDrawer
          tender={selectedTender}
          companyId={activeCompanyId}
          companyName={activeCompanyName}
           followState={followStates[selectedTender.id] ?? "idle"}
           followError={followErrors[selectedTender.id] ?? null}
           onFollow={handlePursueTender}
           onBidPackCreated={handleBidPackCreated}
           onClose={() => setSelectedTender(null)}
        />
      ) : null}
    </>
  );
}
