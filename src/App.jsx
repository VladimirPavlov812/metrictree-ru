import { useRef } from "react";
import { memo } from "react";
import { Handle, Position } from "reactflow";
import AuthModal from "./AuthModal";
import ReactFlow, {
  Background,
  Controls,
  MiniMap,
  addEdge,
  useNodesState,
  useEdgesState,
} from "reactflow";
import "reactflow/dist/style.css";
import { toSvg } from "html-to-image";
import { getNodesBounds, getViewportForBounds } from "reactflow";
import { useState, useCallback, useEffect, useMemo } from "react";
import { nanoid } from "nanoid";
import dagre from "dagre";
import {
  generateMetricTree,
  generateMetricInsight,
  generateMetricDescription,
  suggestMetricNames,
  prioritizeMetrics,
  generateClarifyingQuestions,
  normalizeProductBrief,
  generateExperiment,
} from "./api/gpt";
import { checkLocalQuota, getQuotaInfo } from "./quota";


// === Яндекс.Метрика: отправка событий ===
function ymEvent(name) {
  try {
    if (window?.ym) {
      window.ym(112997205, "reachGoal", name);
    }
  } catch (e) {
    console.warn("YM event error:", e);
  }
}

// 🔹 Анимация подсветки
const pulseStyle = document.createElement("style");
pulseStyle.textContent = `
@keyframes pulseHighlight {
  0% { box-shadow: 0 0 0 rgba(52,211,153,0); opacity: 1; }
  25% { box-shadow: 0 0 10px rgba(52,211,153,0.4); }
  50% { box-shadow: 0 0 20px rgba(52,211,153,0.6); }
  75% { box-shadow: 0 0 10px rgba(52,211,153,0.4); }
  100% { box-shadow: 0 0 0 rgba(52,211,153,0); opacity: 0.9; }
}
`;
document.head.appendChild(pulseStyle);

const tabPulseStyle = document.createElement("style");
tabPulseStyle.textContent = `
@keyframes pulseTab {
  0% { transform: scale(1); }
  50% { transform: scale(1.04); }
  100% { transform: scale(1); }
}
`;
document.head.appendChild(tabPulseStyle);

// Маленький компонент для строки лимита
function QuotaLine({ label, info }) {
  const left = info?.left ?? 0;

  let color = "text-green-700";
  if (left <= 2) color = "text-yellow-700";
  if (left <= 0) color = "text-red-700";

  return (
    <div className="flex justify-between text-sm mb-1">
      <span className="text-gray-600">{label}:</span>
      <span className={color}>
        Осталось: {left}
      </span>
    </div>
  );
}

const feedbackSourceMeta = {
  generate_tree: {
    title: "Спасибо! Можно 30 секунд обратной связи?",
    subtitle: "Вы только что сгенерировали дерево метрик.",
  },
  insight: {
    title: "Спасибо! Можно 30 секунд обратной связи?",
    subtitle: "Вы только что получили разбор метрики и идеи, как её улучшить.",
  },
  experiment: {
    title: "Спасибо! Можно 30 секунд обратной связи?",
    subtitle: "Вы только что сгенерировали эксперимент по метрике.",
  },
  export_miro: {
    title: "Спасибо! Можно 30 секунд обратной связи?",
    subtitle: "Вы только что выгрузили дерево в Miro.",
  },
};



const MetricNode = memo(function MetricNode({ id, data }) {
  const hasChildren = !!data?.hasChildren;
  const isCollapsed = !!data?.isCollapsed;
  return (
    <div className="relative w-full h-full">
      {hasChildren && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            data?.onToggle?.(id);
          }}
          className="
            nodrag absolute left-1 top-1
            w-5 h-5 flex items-center justify-center
            text-[10px] rounded-md
            bg-white/80 hover:bg-white
            border border-gray-200
            text-gray-600
          "
        >
          {isCollapsed ? "▶" : "▼"}
        </button>
      )}

      <div className="w-full h-full flex items-center justify-center text-center">
        <div className="leading-snug break-words">
          {data?.label}
        </div>
      </div>

      <Handle type="target" position={Position.Top} />
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
});


export default function App() {
  
  // === определение мобильной версии ===
  const [isMobile, setIsMobile] = useState(false);
  const nodeTypes = useMemo(() => ({
  business: MetricNode,
  product: MetricNode,
  proxy: MetricNode,
  counter: MetricNode,
  ops: MetricNode,
  }), []);

  // === переключение вкладки при входе в мобильную версию ===
  useEffect(() => {
  if (isMobile) {
    setActiveTab("mobile");
  }
  }, [isMobile]);

  useEffect(() => {
  const update = () => {
    const ua = navigator.userAgent || "";

    const isAndroidPhone =
      /Android/i.test(ua) && /Mobile/i.test(ua);

    const isIPhone =
      /iPhone|iPod/i.test(ua);

    const isIPad =
      /iPad/i.test(ua) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

    setIsMobile(
      (!isIPad && (isAndroidPhone || isIPhone)) ||
      window.innerWidth < 768
    );
  };

  update();

  window.addEventListener("resize", update);
  window.addEventListener("orientationchange", update);

  return () => {
    window.removeEventListener("resize", update);
    window.removeEventListener("orientationchange", update);
  };
}, []);

  const handleOpenPrioritization = () => {
  if (!treeData) return;
  setShowPriorModal(true);
};

const handleCancelGeneration = () => {
  if (generateAbortRef.current) {
    generateAbortRef.current.abort(); // 💥 прерываем запрос
  }

  setLoading(false);
  setShowQuestionsModal(false);
};

const handleRunPrioritization = async () => {
  if (!treeData) return;

  if (!session?.user?.id) {
  setAuthModalReason("prioritization");
  setAuthModalOpen(true);
  return;
  }

  try {
  const hasQuota = await checkServerQuota("prioritization");

  if (!hasQuota) {
  setCreditsModalMode("insufficient");
  setShowCreditsModal(true);
  return;
  }
  } catch (err) {
  console.error("Prioritization quota check error:", err);
  alert("Не удалось проверить лимит приоритизаций.");
  return;
  }

  setPriorLoading(true);
  setPriorResult(null);
  setPriorTopIds([]);
  setPriorAvoidIds([]);

  try {
    const res = await prioritizeMetrics(
      {
        productDescription: JSON.stringify(brief || { raw: description }, null, 2),
        stage: priorStage,
        goal: priorGoal,
        metricsTree: treeData,
      },
      model
    );

    const p = res.prioritization || {};
    const top = Array.isArray(p.topMetrics) ? p.topMetrics : [];
    const avoid = Array.isArray(p.avoidMetrics) ? p.avoidMetrics : [];
    const topIds = top.map(x => x.id).filter(Boolean);
    const avoidIds = avoid.map(x => x.id).filter(Boolean);
    setPriorResult(p);
    setPriorTopIds(topIds);
    setPriorAvoidIds(avoidIds);
    // подсветка: top + avoid + (опционально) ближайшие связи
    setHighlightedNodes([...new Set([...topIds, ...avoidIds])]);
    ymEvent("prioritization");
    await fetchServerQuota();
  } catch (e) {
    console.error(e);
    setPriorResult({ summary: "Ошибка при приоритизации 😢" });
  } finally {
    setPriorLoading(false);
    setTimeout(() => setHighlightedNodes([]), 3000);
  }
};


const openFeedbackModal = (source) => {
  setFeedbackSource(source);
  setFeedbackSubmitting(false);
  setFeedbackSubmitted(false);
  setFeedbackForm({
  task: "",
  nextStep: "",
  reuseScore: "",
  contact: "",
  usefulness: "",
  returnReason: "",
  paidFeature: "",
  });
  setShowFeedbackModal(true);
};

const openNextStepsModal = (source) => {
  setNextStepsSource(source);
  setShowNextStepsModal(true);
};


const tryOpenFeedbackModal = (source) => {
  if (feedbackShownThisSession) return;

  setFeedbackShownThisSession(true);
  openFeedbackModal(source);
};

const handleSubmitFeedback = async () => {
  if (!feedbackForm.task.trim()) {
  alert("Пожалуйста, ответьте на первый вопрос");
  return;
}

if (feedbackSource === "generate_tree") {
  if (!feedbackForm.returnReason.trim()) {
    alert("Пожалуйста, расскажите, что побудило бы вас вернуться");
    return;
  }
} else {
  if (!feedbackForm.nextStep.trim()) {
    alert("Пожалуйста, ответьте на второй вопрос");
    return;
  }
}


  try {
    setFeedbackSubmitting(true);

    const payload = {
    source: feedbackSource,
    answers: {
    task: feedbackForm.task,
    nextStep: feedbackForm.nextStep,
    reuseScore: feedbackForm.reuseScore || null,
    contact: feedbackForm.contact || null,
    usefulness: feedbackForm.usefulness || null,
    returnReason: feedbackForm.returnReason || null,
    paidFeature: feedbackForm.paidFeature || null,
    },
    createdAt: new Date().toISOString(),
    };

    const r = await fetch("/api/feedback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    const data = await r.json().catch(() => ({}));

    if (!r.ok) {
      throw new Error(data?.error || "Не удалось отправить feedback");
    }

    setFeedbackSubmitted(true);
    ymEvent("feedback_submit");
  } catch (e) {
    console.error(e);
    alert(e?.message || "Ошибка отправки формы");
  } finally {
    setFeedbackSubmitting(false);
  }
};


const updateFeedbackField = (field, value) => {
  setFeedbackForm((prev) => ({
    ...prev,
    [field]: value,
  }));
};

const handleGenerateExperiment = async (
  metricArg = null,
  forceRegenerate = false
) => {
  if (experimentLoading) return;

  const metricId = metricArg?.id || selectedMetric?.id;
  const metric = nodes.find((n) => n.id === metricId);

  if (!metric) return;

  // Показываем сохранённый эксперимент бесплатно
  if (metric.data?.metricExperiment && !forceRegenerate) {
    setSelectedMetric(metric);
    setExperiment(metric.data.metricExperiment);
    setShowExperimentModal(true);
    return;
  }

  if (!session?.user?.id) {
    setAuthModalReason("experiment");
    setAuthModalOpen(true);
    return;
  }

  setExperimentLoading(true);

  try {
    const hasQuota = await checkServerQuota("experiment");

    if (!hasQuota) {
      setCreditsModalMode("insufficient");
      setShowCreditsModal(true);
      return;
    }
  } catch (err) {
    console.error("Experiment quota check error:", err);
    alert("Не удалось проверить баланс AI-кредитов.");
    return;
  } finally {
    setExperimentLoading(false);
  }

  setSelectedMetric(metric);
  setShowExperimentModal(true);
  setExperimentLoading(true);

  try {
    const parentEdge = edges.find(
      (e) => e.target === metric.id
    );

    const parent = parentEdge
      ? nodes.find((n) => n.id === parentEdge.source)
      : null;

    const childEdges = edges.filter(
      (e) => e.source === metric.id
    );

    const children = childEdges
      .map((e) => nodes.find((n) => n.id === e.target))
      .filter(Boolean);

    const payload = {
      productDescription: brief ? brief : { raw: description },
      metric: normalizeNode(metric),
      parent: normalizeNode(parent),
      children: children.map(normalizeNode),
    };

    const res = await generateExperiment(payload, model);
    const exp = res.experiment;

    if (!exp || typeof exp !== "object" || exp.error) {
      throw new Error("Не удалось получить эксперимент");
    }

    const metricExperiment = {
      hypothesis: exp.hypothesis ?? "",
      variant: exp.variant ?? "",
      successMetrics: Array.isArray(exp.successMetrics)
        ? exp.successMetrics
        : [],
      guardrails: Array.isArray(exp.guardrails)
        ? exp.guardrails
        : [],
      segment: exp.segment ?? "",
      duration: exp.duration ?? "",
      risks: exp.risks ?? "",
      raw: exp,
    };

    setExperiment(metricExperiment);

    // Сохраняем эксперимент в данных метрики
    const updatedNodes = nodes.map((n) =>
      n.id === metric.id
        ? {
            ...n,
            data: {
              ...n.data,
              metricExperiment,
            },
          }
        : n
    );

    // Сохраняем эксперимент в JSON-дереве
    const addExperiment = (node) => {
      if (!node) return node;

      if (node.id === metric.id) {
        return {
          ...node,
          metricExperiment,
        };
      }

      return {
        ...node,
        children: node.children?.map(addExperiment),
      };
    };

    const updatedTreeData = addExperiment(treeData);

    setNodes(updatedNodes);
    setTreeData(updatedTreeData);

    setSelectedMetric((prev) =>
      prev?.id === metric.id
        ? {
            ...prev,
            data: {
              ...prev.data,
              metricExperiment,
            },
          }
        : prev
    );

    // Сохраняем существующий облачный проект
    if (activeProjectId) {
      await handleSaveToCloud({
        updatedNodes,
        updatedTreeData,
      });
    } else {
      setSaveStatus("idle");
    }

    ymEvent("experiment");
    await fetchServerQuota();
    setPendingFeedbackSource("experiment");

  } catch (e) {
    console.error(e);

    // При ошибке сохраняем предыдущий результат
    if (metric.data?.metricExperiment) {
      setExperiment(metric.data.metricExperiment);
      alert("Не удалось обновить эксперимент. Предыдущий результат сохранён.");
    } else {
      setExperiment({
        error: e?.message || "Ошибка генерации эксперимента",
      });
    }

  } finally {
    setExperimentLoading(false);
  }
};

  const findNodeInTree = (node, id) => {
  if (!node) return null;
  if (node.id === id) return node;
  for (const ch of node.children || []) {
    const found = findNodeInTree(ch, id);
    if (found) return found;
  }
  return null;
  };
  const generateAbortRef = useRef(null);
  const generationIdRef = useRef(null);
  const metricNameById = (id) => findNodeInTree(treeData, id)?.name || id;
  // === Product Brief / Questions flow ===
  const [brief, setBrief] = useState(null);              // нормализованный контекст
  const [briefMeta, setBriefMeta] = useState({           // то, что показывать пользователю
  missingInfo: [],
  assumptions: [],
  });
  const [showQuestionsModal, setShowQuestionsModal] = useState(false);
  const [feedbackShownThisSession, setFeedbackShownThisSession] = useState(false);
  const [feedbackGenerationTrigger, setFeedbackGenerationTrigger] = useState(0);
  
  const [showGuestSavePrompt, setShowGuestSavePrompt] = useState(false);
  const [guestSavePromptDismissed, setGuestSavePromptDismissed] = useState(false);

  const [showFeedbackModal, setShowFeedbackModal] = useState(false);
  const [feedbackSource, setFeedbackSource] = useState(""); // "generate_tree" | "export_miro"
  const [feedbackSubmitting, setFeedbackSubmitting] = useState(false);
  const [feedbackSubmitted, setFeedbackSubmitted] = useState(false);

  const [feedbackForm, setFeedbackForm] = useState({
  task: "",
  nextStep: "",
  reuseScore: "",
  contact: "",
  usefulness: "",
  returnReason: "",
  paidFeature: "",
  });

  const currentFeedbackMeta =
  feedbackSourceMeta[feedbackSource] || feedbackSourceMeta.generate_tree;

  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudProjects, setCloudProjects] = useState([]);
  const [cloudError, setCloudError] = useState("");
  const [showMobileProjects, setShowMobileProjects] = useState(false);
  const [pulseInsightTab, setPulseInsightTab] = useState(true);
  const [questionsLoading, setQuestionsLoading] = useState(false);
  const [questionsList, setQuestionsList] = useState([]); // массив {id, field, question}
  const [answers, setAnswers] = useState({});             // field -> answer string
  const [questionsError, setQuestionsError] = useState("");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [session, setSession] = useState(null);

   useEffect(() => {
  if (
    feedbackGenerationTrigger === 0 ||
    session?.user?.id ||
    guestSavePromptDismissed
  ) {
    return;
  }

  const timer = setTimeout(() => {
    if (document.visibilityState === "visible") {
      setShowGuestSavePrompt(true);
    }
  }, 12000);

  return () => clearTimeout(timer);
  }, [feedbackGenerationTrigger, session?.user?.id, guestSavePromptDismissed]);  

  useEffect(() => {
  if (
  feedbackGenerationTrigger === 0 ||
  feedbackShownThisSession ||
  !session?.user?.id
  ) return;

  const timer = setTimeout(() => {
    if (
  document.visibilityState === "visible" &&
  !showInsightModal &&
  !showExperimentModal &&
  !showQuestionsModal &&
  !showFeedbackModal
  ) {
  tryOpenFeedbackModal("generate_tree");
  }
  }, 60000);

  return () => clearTimeout(timer);
  }, [feedbackGenerationTrigger, feedbackShownThisSession, session?.user?.id]);

  const [referralData, setReferralData] = useState(null);
  const [referralLoading, setReferralLoading] = useState(false);
  const [referralError, setReferralError] = useState("");
  const [rightTab, setRightTab] = useState("metric"); // "metric" | "quota"
  useEffect(() => {
  if (rightTab !== "quota" || !session?.user?.id) {
    setReferralData(null);
    return;
  }

  let cancelled = false;

  const loadReferralData = async () => {
    setReferralLoading(true);
    setReferralError("");

    try {
      const res = await fetch("/api/referrals/me");

      if (!res.ok) {
        throw new Error("Не удалось загрузить реферальную статистику");
      }

      const data = await res.json();

      if (!cancelled) {
        setReferralData(data);
      }
    } catch (err) {
      console.error("Referral load error:", err);

      if (!cancelled) {
        setReferralError(err.message);
      }
    } finally {
      if (!cancelled) {
        setReferralLoading(false);
      }
    }
  };

  loadReferralData();

  return () => {
    cancelled = true;
  };
  }, [rightTab, session?.user?.id]);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalReason, setAuthModalReason] = useState("default");
  const [activeProjectId, setActiveProjectId] = useState(null); // если открыт проект из облака
  const [saveStatus, setSaveStatus] = useState("idle"); // idle | saving | saved | error
  const setAnswer = (field, value) => {
  setAnswers((prev) => ({ ...prev, [field]: value }));
  };
  const [description, setDescription] = useState("");
  const [treeData, setTreeData] = useState(null);
  const [selectedMetric, setSelectedMetric] = useState(null);
  const [metricDescriptionLoading, setMetricDescriptionLoading] =
  useState(false);

  const [metricDescriptionError, setMetricDescriptionError] =
  useState(null);
  const [mobileMenuOpenId, setMobileMenuOpenId] = useState(null);
  const [insight, setInsight] = useState("");
  const [experiment, setExperiment] = useState(null);
  const [experimentLoading, setExperimentLoading] = useState(false);
  const [showExperimentModal, setShowExperimentModal] = useState(false);
  const [loading, setLoading] = useState(false);
  
  const [downloadMenuOpen, setDownloadMenuOpen] = useState(false);
  const [showDesktopTip, setShowDesktopTip] = useState(false);

  const downloadMenuRef = useRef(null);

  useEffect(() => {
  if (!downloadMenuOpen) return;

  const handleOutsideClick = (event) => {
    if (
      downloadMenuRef.current &&
      !downloadMenuRef.current.contains(event.target)
    ) {
      setDownloadMenuOpen(false);
    }
  };

  document.addEventListener("pointerdown", handleOutsideClick);

  return () => {
    document.removeEventListener("pointerdown", handleOutsideClick);
  };
  }, [downloadMenuOpen]);

  const [highlightCreditPack, setHighlightCreditPack] = useState(false);

  useEffect(() => {
  if (!highlightCreditPack) return;

  const timer = setTimeout(() => {
    setHighlightCreditPack(false);
  }, 1200);

  return () => clearTimeout(timer);
  }, [highlightCreditPack]);

  const handleAddCreditsClick = () => {
  setRightTab("quota");
  setHighlightCreditPack(false);

  requestAnimationFrame(() => {
    setHighlightCreditPack(true);
  });
  };
  const [insightLoading, setInsightLoading] = useState(false);
  const [error, setError] = useState("");
  const [showCreditsModal, setShowCreditsModal] = useState(false);
  const [creditsModalMode, setCreditsModalMode] = useState("insufficient");
  const [highlightedNodes, setHighlightedNodes] = useState([]);
  const [activeTab, setActiveTab] = useState("visual");
  const [mobileMenuFor, setMobileMenuFor] = useState(null);
  // === Модалка: Преимущества ===
  const [showBenefitsModal, setShowBenefitsModal] = useState(false);
  const [showMiroPaywall, setShowMiroPaywall] = useState(false);
  const [miroPaywallProjectId, setMiroPaywallProjectId] = useState(null);
  const [miroExporting, setMiroExporting] = useState(false);
  const [showNextStepsModal, setShowNextStepsModal] = useState(false);
  const [nextStepsSource, setNextStepsSource] = useState("");
  const [miroSuccessBoardId, setMiroSuccessBoardId] = useState(null);

  const [miroExportStatus, setMiroExportStatus] = useState("");
  const [miroExportProgress, setMiroExportProgress] = useState(0); // 0..100

  // === Авто-показ онбординга "Преимущества" ===
  useEffect(() => {
  const seen = localStorage.getItem("seen_benefits");

  if (!seen && !isMobile) {
    const timer = setTimeout(() => {
      setShowBenefitsModal(true);
      localStorage.setItem("seen_benefits", "1");
      ymEvent("benefits_auto_open");
    }, 1500);

    return () => clearTimeout(timer);
  }
  }, [isMobile]);



  // === Инсайт модалка ===
  const [showInsightModal, setShowInsightModal] = useState(false);
  const [modalInsight, setModalInsight] = useState("");
  const [insightPending, setInsightPending] = useState(false);
  const [collapsedNodes, setCollapsedNodes] = useState({});
  const toggleCollapse = useCallback((id) => {
  setCollapsedNodes((prev) => ({
    ...prev,
    [id]: !prev[id],
  }));
  }, []);

  const fetchCloudProjects = async () => {
  if (!session?.user?.id) {
    setCloudProjects([]);
    return;
  }

  try {
    setCloudLoading(true);
    setCloudError("");

    const res = await fetch("/api/projects");

    if (!res.ok) {
      throw new Error("Не удалось загрузить проекты");
    }

    const data = await res.json();
    setCloudProjects(data || []);
  } catch (e) {
    console.error(e);
    setCloudError(e?.message || "Не удалось загрузить проекты");
  } finally {
    setCloudLoading(false);
  }
  };

  // === Переключатель модели ===
  const [model, setModel] = useState("gpt-4.1");
  const CREDIT_COSTS = {
  generate: {
    "claude-sonnet-4.6": 15,
    "gpt-4.1": 5,
    "gpt-5.5": 10,
    "gigachat-3.5": 2,
    "yandexgpt-5.1": 5,
  },
  insight: {
    "claude-sonnet-4.6": 8,
    "gpt-4.1": 3,
    "gpt-5.5": 5,
    "gigachat-3.5": 2,
    "yandexgpt-5.1": 3,
  },
  experiment: {
    "claude-sonnet-4.6": 3,
    "gpt-4.1": 2,
    "gpt-5.5": 5,
    "gigachat-3.5": 1,
    "yandexgpt-5.1": 2,
  },
  suggestion: {
    "claude-sonnet-4.6": 5,
    "gpt-4.1": 2,
    "gpt-5.5": 1,
    "gigachat-3.5": 1,
    "yandexgpt-5.1": 2,
  },
  prioritization: {
    "claude-sonnet-4.6": 7,
    "gpt-4.1": 3,
    "gpt-5.5": 10,
    "gigachat-3.5": 1,
    "yandexgpt-5.1": 3,
  },
  };

  useEffect(() => {
  if (!session?.user?.id && model === "yandexgpt-5.1") {
    setModel("gpt-4.1");
  }
  }, [session, model]);
  // === Приоритизация метрик ===
  const [priorLoading, setPriorLoading] = useState(false);
  const [showPriorModal, setShowPriorModal] = useState(false);
  const [priorStage, setPriorStage] = useState("MVP"); // MVP | Growth | Scale
  const [priorGoal, setPriorGoal] = useState("activation"); // activation | retention | revenue
  const [priorResult, setPriorResult] = useState(null); // json result
  const [priorTopIds, setPriorTopIds] = useState([]);
  const [priorAvoidIds, setPriorAvoidIds] = useState([]);
  // === Модалки добавления/редактирования ===
  const [showAddModal, setShowAddModal] = useState(false);
  const [newMetricName, setNewMetricName] = useState("");
  const [newMetricType, setNewMetricType] = useState("proxy");
  const [metricSuggestions, setMetricSuggestions] = useState([]);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [editMetricName, setEditMetricName] = useState("");
  const [pendingFeedbackSource, setPendingFeedbackSource] = useState(null);
  const [editMetricType, setEditMetricType] = useState("proxy");
  const [nodes, setNodes, onNodesChange] = useNodesState([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState([]);
  const childrenByParent = useMemo(() => {
  const m = new Map();
  for (const e of edges) {
    if (!m.has(e.source)) m.set(e.source, []);
    m.get(e.source).push(e.target);
  }
  return m;
  }, [edges]);
  const hiddenSet = useMemo(() => {
  const hidden = new Set();
  const hideSubtree = (rootId) => {
    const stack = [...(childrenByParent.get(rootId) || [])];
    const seen = new Set();
    while (stack.length) {
      const cur = stack.pop();
      if (!cur || seen.has(cur)) continue;
      seen.add(cur);
      hidden.add(cur);

      const kids = childrenByParent.get(cur) || [];
      for (const k of kids) stack.push(k);
    }
  };

  for (const [id, isCollapsed] of Object.entries(collapsedNodes)) {
    if (isCollapsed) hideSubtree(id);
  }

  return hidden;
  }, [childrenByParent, collapsedNodes]);

  const visibleEdges = useMemo(() => {
  return edges.filter(
    (e) => !hiddenSet.has(e.source) && !hiddenSet.has(e.target)
  );
  }, [edges, hiddenSet]);

  const hasChildrenSet = useMemo(() => {
  const s = new Set();
  for (const e of edges) s.add(e.source);
  return s;
  }, [edges]);

  const visibleNodes = useMemo(() => {
  return nodes
    .map((n) => {
      const isTop = priorTopIds.includes(n.id);
      const isAvoid = priorAvoidIds.includes(n.id);
      const isHL = highlightedNodes.includes(n.id);

      const baseStyle = n.style || {};
      const style = { ...baseStyle };

      // defaults
      style.animation = "none";
      style.boxShadow = "0 0 2px rgba(0,0,0,0.05)";
      style.border = "1px solid #ccc";
      style.opacity = 1;

      if (isAvoid) {
        style.opacity = 0.45;
        style.border = "1px dashed #9ca3af";
      }

      if (isTop) {
        style.opacity = 1;
        style.border = "3px solid #34d399";
        style.animation = "pulseHighlight 1.5s ease-in-out infinite";
        style.boxShadow = "0 0 10px rgba(52,211,153,0.55)";
      } else if (isHL && !isAvoid) {
        style.border = "2px solid #34d399";
        style.animation = "pulseHighlight 1.5s ease-in-out infinite";
        style.boxShadow = "0 0 8px rgba(52,211,153,0.5)";
      }

      return {
        ...n,
        style,
        data: {
          ...n.data,
          hasChildren: hasChildrenSet.has(n.id),
          isCollapsed: !!collapsedNodes[n.id],
          onToggle: toggleCollapse,
        },
      };
    })
    .filter((n) => !hiddenSet.has(n.id));
  }, [
  nodes,
  hasChildrenSet,
  collapsedNodes,
  hiddenSet,
  toggleCollapse,
  priorTopIds,
  priorAvoidIds,
  highlightedNodes,
  ]);

  // === Лимиты (для отображения) ===
  const [creditBalance, setCreditBalance] = useState({
  freeCredits: 0,
  paidCredits: 0,
  left: 0,
  });

  const [miroPurchases, setMiroPurchases] = useState({
  lifetimeAccess: false,
  purchases: [],
});

const [miroPurchasesLoading, setMiroPurchasesLoading] = useState(false);
const [miroPurchasesError, setMiroPurchasesError] = useState("");

useEffect(() => {
  if (rightTab !== "quota" || !session?.user?.id) return;

  let cancelled = false;

  const loadMiroPurchases = async () => {
    setMiroPurchasesLoading(true);
    setMiroPurchasesError("");

    try {
      const res = await fetch("/api/miro/purchases");

      if (!res.ok) {
        throw new Error("Не удалось загрузить покупки Miro");
      }

      const data = await res.json();

      if (!cancelled) {
        setMiroPurchases({
          lifetimeAccess: Boolean(data.lifetimeAccess),
          purchases: data.purchases || [],
        });
      }
    } catch (err) {
      console.error("Miro purchases load error:", err);
      if (!cancelled) setMiroPurchasesError(err.message);
    } finally {
      if (!cancelled) setMiroPurchasesLoading(false);
    }
  };

  loadMiroPurchases();

  return () => {
    cancelled = true;
  };
}, [rightTab, session?.user?.id]);

  const STORAGE_KEY = "metrictree_data_v1";
  const nodeWidth = 230;
  const nodeHeight = 120;
  const reactFlowWrapperRef = useRef(null);
  const [reactFlowInstance, setReactFlowInstance] = useState(null);
  const [treeOpenVersion, setTreeOpenVersion] = useState(0);

  useEffect(() => {
  if (!reactFlowInstance || !treeData?.id) return;

  const frame = requestAnimationFrame(() => {
    const rootNode = reactFlowInstance.getNode(treeData.id);
    const wrapper = reactFlowWrapperRef.current;

    if (!rootNode || !wrapper) return;

    const zoom = 0.5;
    const width = wrapper.clientWidth;
    const height = wrapper.clientHeight;

    const rootX =
      rootNode.position.x + nodeWidth / 2;

    const rootY =
      rootNode.position.y + nodeHeight / 2;

    reactFlowInstance.setViewport({
      x: width / 2 - rootX * zoom,
      y: height * 0.2 - rootY * zoom,
      zoom,
    });
  });

  return () => cancelAnimationFrame(frame);
}, [reactFlowInstance, treeData?.id, treeOpenVersion]);

  const getLayoutedElements = (nodes, edges, direction = "TB") => {
    const dagreGraph = new dagre.graphlib.Graph();
    dagreGraph.setDefaultEdgeLabel(() => ({}));
    dagreGraph.setGraph({ rankdir: direction, ranksep: 90, nodesep: 35 });

    nodes.forEach((node) =>
      dagreGraph.setNode(node.id, { width: nodeWidth, height: nodeHeight })
    );
    edges.forEach((edge) => dagreGraph.setEdge(edge.source, edge.target));
    dagre.layout(dagreGraph);

    const layoutedNodes = nodes.map((node) => {
      const { x, y } = dagreGraph.node(node.id);
      node.position = { x: x - nodeWidth / 2, y: y - nodeHeight / 2 };
      return node;
    });
    return { nodes: layoutedNodes, edges };
  };

  const refreshQuotaView = () => {
  if (session?.user?.id) {
    fetchServerQuota();
  }
  };


  const fetchServerQuota = async () => {
  if (!session?.user?.id) return;

  try {
    const res = await fetch("/api/quota");

    if (!res.ok) {
      throw new Error("Не удалось загрузить лимиты");
    }

    const data = await res.json();

    setCreditBalance(data.credits);
    return data.credits;

  } catch (err) {
    console.error("Quota load error:", err);
    return null;
  }
  };

  
  const redirectToRobokassa = (data) => {
  if (!data.paymentForm?.action || !data.paymentForm?.fields) {
    throw new Error("Не получены параметры оплаты");
  }

  if (!data.paymentId) {
    throw new Error("Не получен номер платежа");
  }

  sessionStorage.setItem(
    "metrictree_pending_payment_id",
    String(data.paymentId)
  );

  const form = document.createElement("form");
  form.method = "POST";
  form.action = data.paymentForm.action;
  form.style.display = "none";

  for (const [name, value] of Object.entries(data.paymentForm.fields)) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = String(value);
    form.appendChild(input);
  }

  document.body.appendChild(form);
  form.submit();
  };



  const handleBuyPro = async () => {
  try {
    const res = await fetch("/api/payments/pro", {
      method: "POST",
    });

    const data = await res.json();

    if (!res.ok) {
      throw new Error(data?.error || "Не удалось создать платёж");
    }
    redirectToRobokassa(data);


  } catch (err) {
    console.error("Pro payment error:", err);
    alert("Не удалось перейти к оплате. Попробуйте ещё раз.");
  }
  };

  
  const handleBuyMiroExport = async (projectId) => {
  try {
    if (!projectId) {
      throw new Error("Сначала необходимо сохранить дерево");
    }

    const res = await fetch("/api/payments/miro-export", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ projectId }),
    });

    const data = await res.json();

    if (!res.ok) {
      throw new Error(data?.error || "Не удалось создать платёж");
    }

    if (data.alreadyPaid) {
    alert(
    "Это дерево уже оплачено. " +
    "Вы можете экспортировать его в Miro бесплатно."
    );
    return;
    }

    sessionStorage.setItem(
      "metrictree_pending_miro_project_id",
      projectId
    );

    redirectToRobokassa(data);
  } catch (err) {
    console.error("Miro payment error:", err);
    alert(
      "Не удалось перейти к оплате экспорта: " +
      (err?.message || "Неизвестная ошибка")
    );
  }
  };


  const checkServerQuota = async (type) => {
  const res = await fetch("/api/quota");

  if (!res.ok) {
    throw new Error("Не удалось проверить баланс кредитов");
  }

  const data = await res.json();
  const creditsLeft = data?.credits?.left ?? 0;
  const cost = CREDIT_COSTS[type]?.[model];

  if (!cost) {
    throw new Error("Неизвестная стоимость AI-операции");
  }

  return creditsLeft >= cost;
  };

  useEffect(() => {
  if (!session?.user?.id) return;

  const pending = sessionStorage.getItem("metrictree_pending_autosave");
  if (pending !== "1") return;

  if (!treeData && nodes.length === 0) {
    sessionStorage.removeItem("metrictree_pending_autosave");
    return;
  }

  // Убираем флаг до запроса, чтобы избежать повторного сохранения
  sessionStorage.removeItem("metrictree_pending_autosave");

  const autoSave = async () => {
    try {
      setSaveStatus("saving");

      const payload = {
        description,
        nodes,
        edges,
        treeData,
        brief: brief || null,
        model,
        savedAt: new Date().toISOString(),
      };

      const name = description.trim().slice(0, 80) || "Моё дерево метрик";

      const res = await fetch("/api/projects", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name,
          data: payload,
        }),
      });

      if (!res.ok) {
        throw new Error("Не удалось автоматически сохранить дерево");
      }

      const created = await res.json();

      setActiveProjectId(created?.id || null);
      setSaveStatus("saved");

      // Подсказка о работе на компьютере после первого автосохранения
      if (window.matchMedia("(max-width: 767px)").matches) {
      const tipKey = `metrictree_desktop_tip_${session.user.id}`;

      if (!localStorage.getItem(tipKey)) {
      localStorage.setItem(tipKey, "1");
      setShowDesktopTip(true);
      }
      }

      const projectsRes = await fetch("/api/projects");
      if (projectsRes.ok) {
      const projects = await projectsRes.json();
      setCloudProjects(projects || []);
      }

    } catch (err) {
      console.error("Auto-save error:", err);
      setSaveStatus("error");
    }
  };

  autoSave();
  }, [session?.user?.id]);


  const handleSaveToCloud = async ({
  forceNew = false,
  updatedNodes = null,
  updatedTreeData = null,
  } = {}) => {
  if (!session?.user?.id) {
  setAuthModalReason("save_project");
  setAuthModalOpen(true);
  return;
  }

  if (!treeData && (!nodes?.length || !edges?.length)) {
    alert("Сначала сгенерируйте дерево 🙂");
    return;
  }

  try {
    setSaveStatus("saving");

    
  const payload = {
  description,
  nodes: updatedNodes ?? nodes,
  edges,
  treeData: updatedTreeData ?? treeData,
  brief: brief || null,
  model,   
  savedAt: new Date().toISOString(),
  };


    // Если уже открыт проект и не просим "как новый" — делаем UPDATE
    if (activeProjectId && !forceNew) {
      const res = await fetch(`/api/projects/${activeProjectId}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          data: payload,
        }),
      });

      if (!res.ok) {
        throw new Error("Не удалось сохранить проект");
      }

      setSaveStatus("saved");
      await fetchCloudProjects(); // чтобы updated_at/сортировка обновились
      return;
    }

    // Иначе — создаём новый (INSERT) с именем
    const input = prompt(
      "Название проекта (можно оставить пустым):",
      "MetricTree проект"
    );

    if (input === null) {
      setSaveStatus("idle");
      return; // ✅ Cancel — не сохраняем
    }

    const name = input.trim() || "MetricTree проект";
    const res = await fetch("/api/projects", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name,
        data: payload,
      }),
    });

    if (!res.ok) {
      throw new Error("Не удалось создать проект");
    }

    const created = await res.json();

    // сделаем новый проект активным (чтобы дальше сохранять поверх)
    setActiveProjectId(created?.id || null);

    setSaveStatus("saved");
    await fetchCloudProjects();
  } catch (e) {
    console.error(e);
    setSaveStatus("error");
    alert("❌ Ошибка сохранения: " + (e?.message || "unknown"));
  }
  };

  useEffect(() => {
  const loadSession = async () => {
    try {
      const res = await fetch("/api/auth/me");

      if (!res.ok) {
        setSession(null);
        return;
      }

      const data = await res.json();

      setSession({
        user: data.user,
      });
    } catch (e) {
      console.error("Session load error:", e);
      setSession(null);
    }
  };

  loadSession();
  }, []);

    useEffect(() => {
    const params = new URLSearchParams(window.location.search);

     const miroToken = params.get("miro_token");
    if (miroToken) {
    // Сохраняем токен в куку
    document.cookie = `miro_access_token=${miroToken}; path=/; max-age=${7 * 24 * 60 * 60}; SameSite=Lax`;
    // Очищаем URL
    params.delete("miro_token");
    params.delete("miro");
    window.history.replaceState({}, "", window.location.pathname + window.location.hash);
    alert("✅ Miro успешно подключен!");
    }  

    const payment = params.get("payment");

    if (payment !== "success" && payment !== "fail") return;
    if (!session?.user?.id) return;

    params.delete("payment");
    const query = params.toString();
    window.history.replaceState(
      {},
      "",
      window.location.pathname + (query ? `?${query}` : "") + window.location.hash
    );

    const paymentId = sessionStorage.getItem("metrictree_pending_payment_id");

    if (payment === "fail") {
    sessionStorage.removeItem("metrictree_pending_payment_id");

    const miroProjectId = sessionStorage.getItem(
    "metrictree_pending_miro_project_id"
    );

    if (miroProjectId) {
    sessionStorage.removeItem("metrictree_pending_miro_project_id");
    alert("Оплата экспорта Miro не завершена.");
    } else {
    alert("Оплата не завершена. AI-кредиты не начислены.");
    }

    return;
    }

    if (!paymentId || !/^\d+$/.test(paymentId)) {
      alert("Не удалось определить номер платежа. Если оплата прошла, обновите страницу и проверьте остаток операций или обратитесь в поддержку.");
      return;
    }

    let cancelled = false;
    let timer;
    let attempts = 0;

    const checkPayment = async () => {
      if (cancelled) return;

      try {
        const res = await fetch(`/api/payments/${encodeURIComponent(paymentId)}/status`);
        if (!res.ok) throw new Error(`Payment status HTTP ${res.status}`);
        const data = await res.json();
        if (cancelled) return;

        if (data.status === "paid") {
        sessionStorage.removeItem("metrictree_pending_payment_id");

      const miroProjectId = sessionStorage.getItem(
      "metrictree_pending_miro_project_id"
      );

      if (miroProjectId) {
      sessionStorage.removeItem("metrictree_pending_miro_project_id");

        if (!cancelled) {
        alert(
        "Оплата подтверждена! Экспорт дерева в Miro разблокирован. " +
        "Откройте сохранённый проект и нажмите «Экспорт в Miro»."
        );
        }
        } else {
        await fetchServerQuota();

        if (!cancelled) {
        alert(
        "Оплата подтверждена! 300 AI-кредитов начислены на ваш баланс."
        );
        }
        }

        return;
        }

        if (data.status === "failed") {
          sessionStorage.removeItem("metrictree_pending_payment_id");
          alert("Платёж не прошёл. Операции не начислены.");
          return;
        }
      } catch (err) {
        console.error("Payment status check error:", err);
      }

      attempts += 1;
      if (attempts < 10) {
        timer = window.setTimeout(checkPayment, 3000);
      } else if (!cancelled) {
        alert("Подтверждение платежа пока не получено. Проверьте остаток операций позднее. Если деньги списаны, обратитесь в поддержку, указав номер платежа: " + paymentId);
      }
    };

    timer = window.setTimeout(checkPayment, 1500);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [session?.user?.id]);

  useEffect(() => {
  if (isFullscreen) {
    setActiveTab("visual");
  }
  }, [isFullscreen]);

  useEffect(() => {
  const timer = setTimeout(() => {
    setPulseInsightTab(false);
  }, 10000); // 10 секунд

  return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
  if (session?.user?.id) {
    fetchCloudProjects();
    fetchServerQuota();
  } else {
    setCloudProjects([]);
    refreshQuotaView();
  }

  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.user?.id]);

  // === восстановление дерева ===
  useEffect(() => {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (parsed.nodes && parsed.edges) {
          setDescription(parsed.description || "");
          setNodes(parsed.nodes);
          setEdges(parsed.edges);
          setTreeData(parsed.treeData || null);
        }
      } catch (e) {
        console.warn("Ошибка при чтении localStorage:", e);
      }
    }
    // одновременно подтянем состояние квот
    refreshQuotaView();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // === автосохранение ===
  useEffect(() => {
    if (nodes.length > 0 || edges.length > 0) {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ description, nodes, edges, treeData })
      );
    }
  }, [nodes, edges, description, treeData]);


  const openCloudProject = async (projectId) => {
  try {
    setCloudLoading(true);
    setCloudError("");

    const res = await fetch(`/api/projects/${projectId}`);

    if (!res.ok) {
      throw new Error("Не удалось открыть проект");
    }

    const data = await res.json();

    const payload = data?.data || {};
    const {
      description: d = "",
      nodes: n = [],
      edges: e = [],
      treeData: t = null,
      brief: b = null,
    } = payload;

    setDescription(d);
    setNodes(n);
    setEdges(e);
    setTreeData(t);
    setBrief(b);
    setTreeOpenVersion((prev) => prev + 1);

    setSelectedMetric(null);
    setInsight("");

    // (необязательно) обновить localStorage, чтобы не терять оффлайн-копию
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ description: d, nodes: n, edges: e, treeData: t })
    );

    alert("✅ Проект открыт");
    setActiveProjectId(data.id);
    setSaveStatus("saved");


  } catch (err) {
    console.error(err);
    alert("❌ Не удалось открыть проект: " + (err?.message || "unknown"));
  } finally {
    setCloudLoading(false);
  }
  };

  const deleteCloudProject = async (projectId) => {
  if (!confirm("Удалить проект из облака?")) return;

  try {
    setCloudLoading(true);
    setCloudError("");

    const res = await fetch(`/api/projects/${projectId}`, {
      method: "DELETE",
    });

    if (!res.ok) {
      throw new Error("Не удалось удалить проект");
    }

    setCloudProjects((prev) => prev.filter((p) => p.id !== projectId));
  } catch (e) {
    console.error(e);
    alert("❌ Ошибка удаления: " + (e?.message || "unknown"));
  } finally {
    setCloudLoading(false);
  }
  };

  const handleDownloadCsv = () => {
    if (!session?.user?.id) {
  setAuthModalReason("export_csv");
  setAuthModalOpen(true);
  return;
  }
  
  try {
    if (!nodes?.length) throw new Error("Нет узлов для экспорта");
    const exportNodes = nodes.filter((n) => !n.hidden);
    // childId -> parentId (берем первое входящее ребро)
    const parentByChild = new Map();
    edges.forEach((e) => {
      if (!parentByChild.has(e.target)) parentByChild.set(e.target, e.source);
    });

    const nodeById = new Map(exportNodes.map((n) => [n.id, n]));
    const getName = (id) => nodeById.get(id)?.data?.label || id;

    // level + path (вверх по parent)
    const getPathInfo = (id) => {
      const seen = new Set();
      const parts = [];
      let cur = id;
      let level = 0;

      while (cur && !seen.has(cur)) {
        seen.add(cur);
        parts.push(getName(cur));
        cur = parentByChild.get(cur);
        level += 1;
      }

      // parts: child->...->root, разворачиваем
      const path = parts.reverse().join(" > ");
      // level: количество шагов, но удобнее уровень "root=0"
      const depth = Math.max(0, parts.length - 1);

      return { depth, path };
    };

    const typeLabel = (t) =>
      t === "business"
        ? "Business"
        : t === "product"
        ? "Product"
        : t === "proxy"
        ? "Proxy"
        : t === "counter"
        ? "Counter"
        : t === "ops"
        ? "Ops"
        : "Unknown";

    // CSV escaping
    const csvCell = (v) => {
      const s = v == null ? "" : String(v);
      // если есть запятая/кавычка/перенос строки — экранируем
      if (/[",\n\r]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
      return s;
    };

    // Заголовки под импорт "как карточки" + служебные поля
    const header = [
      "title",        // главное: Miro обычно использует это как заголовок карточки
      "type",
      "id",
      "parentId",
      "parentTitle",
      "level",
      "path",
      "x",
      "y",
    ];

    const rows = exportNodes.map((n) => {
      const title = n.data?.label || n.id;
      const parentId = parentByChild.get(n.id) || "";
      const parentTitle = parentId ? getName(parentId) : "";
      const { depth, path } = getPathInfo(n.id);

      // координаты (на будущее; Miro при CSV может их игнорить, но полезно хранить)
      const x = Math.round((n.position?.x ?? 0) + nodeWidth / 2);
      const y = Math.round((n.position?.y ?? 0) + nodeHeight / 2);

      return [
        title,
        typeLabel(n.type),
        n.id,
        parentId,
        parentTitle,
        depth,
        path,
        x,
        y,
      ].map(csvCell).join(",");
    });

    const csv = [header.join(","), ...rows].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);

    const a = document.createElement("a");
    a.href = url;
    a.download = "metrictree_miro.csv";
    a.click();

    URL.revokeObjectURL(url);

    ymEvent("export_csv");
    openNextStepsModal("export_csv");
  } catch (e) {
    console.error(e);
    alert(e?.message || "Не удалось скачать CSV 😢");
  }
  };

  const handleDownloadTxt = () => {
  if (!session?.user?.id) {
    setAuthModalReason("export_txt");
    setAuthModalOpen(true);
    return;
  }

  if (!treeData) return;

  try {
    const text = renderTreeText(treeData);
    const blob = new Blob(["\uFEFF", text], {
      type: "text/plain;charset=utf-8",
    });

    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");

    a.href = url;
    a.download = "metrictree.txt";
    document.body.appendChild(a);
    a.click();
    a.remove();

    URL.revokeObjectURL(url);

    ymEvent("export_txt");
  } catch (error) {
    console.error("TXT export error:", error);
    alert("Не удалось скачать TXT");
  }
  };
  
  const handleSave = () => {
    const data = { description, nodes, edges, treeData };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    alert("✅ Дерево метрик сохранено!");
  };

  const handleClear = () => {
    if (confirm("Очистить текущее дерево?")) {
      localStorage.removeItem(STORAGE_KEY);
      setDescription("");
      setNodes([]);
      setEdges([]);
      setTreeData(null);
      setSelectedMetric(null);
      setInsight("");
      setActiveProjectId(null);
      setSaveStatus("idle");
    }
  };

  // === текстовое дерево ===
  const renderTreeText = (node, level = 0) => {
    if (!node) return "";
    const indent = " ".repeat(level * 2);

    const typeLabel =
      node.type === "business"
        ? "Business"
        : node.type === "product"
        ? "Product"
        : node.type === "proxy"
        ? "Proxy"
        : node.type === "counter"
        ? "Counter"
        : node.type === "ops"
        ? "Ops"
        : "Unknown";

    let text = `${indent}${typeLabel}: ${node.name}\n`;

    node.children?.forEach((child) => {
      text += renderTreeText(child, level + 1);
    });

    return text;
  };

  // === вспомогательная функция: обновить узел в JSON-дереве ===
  const updateNodeInTree = (tree, idToUpdate, newName, newType) => {
  if (!tree) return null;

  // если это нужный узел — возвращаем обновлённый
  if (tree.id === idToUpdate) {
    return {
      ...tree,
      name: newName,
      type: newType,
    };
  }

  // иначе идём вглубь
  return {
    ...tree,
    children:
      tree.children?.map((child) =>
        updateNodeInTree(child, idToUpdate, newName, newType)
      ) || [],
  };
  };

  // === вспомогательная функция: добавить узел в JSON-дерево ===
  const addNodeToTree = (tree, parentId, newNode) => {
    if (!tree) return tree;

    // если это тот самый родитель
    if (tree.id === parentId) {
      return {
        ...tree,
        children: [...(tree.children || []), newNode],
      };
    }

    // иначе рекурсивно обходим детей
    return {
      ...tree,
      children:
        tree.children?.map((child) =>
          addNodeToTree(child, parentId, newNode)
        ) || [],
    };
  };

  // === вспомогательная функция: удалить узел из JSON-дерева ===
  const removeNodeFromTree = (tree, idToRemove) => {
  if (!tree) return null;
  // если это сам удаляемый узел — возвращаем null,
  // родитель потом отфильтрует
  if (tree.id === idToRemove) {
    return null;
  }

  const newChildren =
    tree.children
      ?.map((child) => removeNodeFromTree(child, idToRemove))
      .filter(Boolean) || [];

  return {
    ...tree,
    children: newChildren,
  };
  };

  // === построение графа ===
  const buildGraph = useCallback((tree) => {
    if (!tree) return { nodes: [], edges: [] };
    const color =
      tree.type === "business"
        ? "#4da3ff"
        : tree.type === "product"
        ? "#22c55e"
        : tree.type === "proxy"
        ? "#9ca3af"
        : tree.type === "counter"
        ? "#f87171"
        : "#fbbf24";

    const nodes = [
      {
        id: tree.id,
        data: { label: tree.name },
        position: { x: 0, y: 0 },
        type: tree.type,
        draggable: true,
        style: {
          background: color,
          borderRadius: 14,
          padding: 12,
          fontSize: 17,
          fontWeight: 500,
          color: "#1c1c1e",
          border: "1px solid #ccc",
          cursor: "grab",
          textAlign: "center",
          boxShadow: "0 2px 4px rgba(0,0,0,0.08)",
          transition: "all 0.25s ease",

          // ✅ добавь это
          width: nodeWidth,
          height: nodeHeight,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          whiteSpace: "normal",
          wordBreak: "break-word",
          lineHeight: 1.2,  
        },
      },
    ];

    const edges = [];
    tree.children?.forEach((child) => {
      edges.push({ id: `${tree.id}-${child.id}`, source: tree.id, target: child.id });
      const { nodes: cNodes, edges: cEdges } = buildGraph(child);
      nodes.push(...cNodes);
      edges.push(...cEdges);
    });
    return { nodes, edges };
  }, []);

  // === генерация дерева ===
  const handleGenerate = async (e) => {
  e.preventDefault();
  if (!description.trim()) return;

  let generationId = null;

    if (session?.user?.id) {
    try {
    const res = await fetch("/api/generate/start", {
    method: "POST",
    headers: {
    "Content-Type": "application/json",
    },
    body: JSON.stringify({ model }),
    });

    const data = await res.json();

    if (!res.ok) {
    if (res.status === 429) {
    try {
      const hasCredits = await checkServerQuota("generate");

      if (!hasCredits) {
        setError("");
        setCreditsModalMode("insufficient");
        setShowCreditsModal(true);
      } else {
        setError("Не удалось начать генерацию. Попробуйте позже.");
      }
    } catch (quotaError) {
      console.error("Quota check error:", quotaError);
      setError("Не удалось проверить баланс кредитов.");
    }
    } else {
    setError("Не удалось начать генерацию.");
    }

    return;
    }

    generationId = data.generationId;
    generationIdRef.current = generationId;
    await fetchServerQuota();
  } catch (err) {
    console.error("Generate start error:", err);
    setError("Не удалось начать генерацию.");
    return;
  }
}


  // Для гостя — 1 бесплатная генерация дерева.
  // Для авторизованного пользователя гостевой лимит не применяется.
  if (!session?.user?.id) {
  const quota = checkLocalQuota("generate_tree", 1);

  if (!quota.ok) {
  setAuthModalReason("generation_limit");
  setAuthModalOpen(true);
  return;
  }

  refreshQuotaView();
  } 


  setLoading(true);
  setSelectedMetric(null);
  setActiveProjectId(null);
  setSaveStatus("idle");
  setInsight("");
  setError("");
  setQuestionsError("");
  try {

        // ✅ НОВОЕ: GPT-4.1 — сразу генерим, без уточняющих вопросов
    if (model === "gpt-4.1") {
      const briefRes = await normalizeProductBrief(
      { productDescription: description, answers: {} },
      model,
      { generationId }
      );
      const b = briefRes.brief;
      setBrief(b);

      const treeRes = await generateMetricTree(
      b,
      model,
      { generationId }
      );

      ymEvent("generate_tree");

      const treeJson = treeRes.tree;

      setBriefMeta({
        missingInfo: treeRes.meta?.missingInfo || [],
        assumptions: treeRes.meta?.assumptions || [],
      });

      const { nodes, edges } = buildGraph(treeJson);
      const { nodes: layoutedNodes, edges: layoutedEdges } =
        getLayoutedElements(nodes, edges, "TB");

      setNodes(layoutedNodes);
      setEdges(layoutedEdges);
      setTreeData(treeJson);
      setFeedbackGenerationTrigger((prev) => prev + 1);
      logGuestGeneration(description);
      
      return; // важно
    }

    // 1) Сначала попросим GPT сгенерировать уточняющие вопросы
    setQuestionsLoading(true);
    const qRes = await generateClarifyingQuestions(
    description,
    model,
    { generationId }
    );
    const q = qRes?.questions?.questions || qRes?.questions || [];
    const list = Array.isArray(q) ? q : [];
    setQuestionsList(list);

    // Если вопросов нет — идём сразу в генерацию (значит описания достаточно)
    if (list.length === 0) {
      const briefRes = await normalizeProductBrief({
        productDescription: description,
        answers: {},
      }, model);

      const b = briefRes.brief;
      setBrief(b);

      const treeRes = await generateMetricTree(
      b,
      model,
      { generationId }
      );

      ymEvent("generate_tree");
      const treeJson = treeRes.tree;

      setBriefMeta({
        missingInfo: treeRes.meta?.missingInfo || [],
        assumptions: treeRes.meta?.assumptions || [],
      });

      const { nodes, edges } = buildGraph(treeJson);
      const { nodes: layoutedNodes, edges: layoutedEdges } =
        getLayoutedElements(nodes, edges, "TB");

      setNodes(layoutedNodes);
      setEdges(layoutedEdges);
      setTreeData(treeJson);
      setFeedbackGenerationTrigger((prev) => prev + 1);
      logGuestGeneration(description);
      
      return;
    }
    // 2) Есть вопросы → откроем модалку и остановимся.
    // Ответы соберём в модалке, а финальная генерация будет по кнопке "Продолжить"
    setAnswers({});
    setShowQuestionsModal(true);
    ymEvent("questions_open");
  } catch (err) {
    console.error(err);
    setError(err.message || "Ошибка при подготовке вопросов/генерации");
  } finally {
    setQuestionsLoading(false);
    setLoading(false);
  }
  };


  const logGuestGeneration = (originalDescription) => {
  if (session?.user?.id) return;

  fetch("/api/analytics/guest-generation", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    credentials: "same-origin",
    body: JSON.stringify({
      description: originalDescription,
    }),
  }).catch((err) => {
    console.warn("Guest generation analytics failed:", err);
  });
  };


  const handleConfirmQuestions = async () => {
  // ✅ старт новой “сессии” генерации, которую можно отменить
  const controller = new AbortController();
  generateAbortRef.current = controller;
  setActiveProjectId(null);
  setSaveStatus("idle");
  setLoading(true);
  setError("");
  setQuestionsError("");

  try {
    // 1) Нормализуем brief из текста + ответов
    // ВАЖНО: normalizeProductBrief должен уметь прокидывать signal в fetch
    console.log("GPT step 1: normalizeProductBrief", {
  model,
  descriptionLength: description.length,
  answers,
});

let b;

try {
  const briefRes = await normalizeProductBrief(
    { productDescription: description, answers },
    model,
    {
      signal: controller.signal,
      generationId: generationIdRef.current,
    }
  );

  b = briefRes?.brief;
} catch (err) {
  if (err?.name === "AbortError") throw err;

  console.warn(
    "normalizeProductBrief failed, using raw product context:",
    err
  );

  b = {
    productDescription: description,
    answers,
  };
}

setBrief(b);

console.log("GPT step 2: generateMetricTree", {
  model,
  brief: b,
});

let treeRes;

try {
  treeRes = await generateMetricTree(
  b,
  model,
  {
    signal: controller.signal,
    generationId: generationIdRef.current,
  }
);
} catch (err) {
  console.error("Ошибка на шаге generateMetricTree:", err);

  throw new Error(
    `Ошибка генерации дерева: ${
      err?.message || String(err)
    }`
  );
}

    // если отменили — просто выходим (на всякий случай)
    if (controller.signal.aborted) return;

    ymEvent("generate_tree");

    const treeJson = treeRes.tree;

    console.log("RAW TREE JSON:", JSON.stringify(treeJson, null, 2));

    setBriefMeta({
      missingInfo: treeRes.meta?.missingInfo || [],
      assumptions: treeRes.meta?.assumptions || [],
    });

    // 3) Строим граф + лейаут
    const { nodes, edges } = buildGraph(treeJson);
    const { nodes: layoutedNodes, edges: layoutedEdges } =
      getLayoutedElements(nodes, edges, "TB");

    setNodes(layoutedNodes);
    setEdges(layoutedEdges);
    setTreeData(treeJson);
    setFeedbackGenerationTrigger((prev) => prev + 1);
    logGuestGeneration(description);
    
    // 4) закрываем модалку
    setShowQuestionsModal(false);
  } catch (err) {
    // ✅ корректно обрабатываем отмену
    if (err?.name === "AbortError") return;

    console.error(err);
    setQuestionsError(err?.message || "Ошибка при генерации после уточнения 😢");
  } finally {
    // чистим ref, чтобы не было “старой” отмены
    if (generateAbortRef.current === controller) {
      generateAbortRef.current = null;
    }
    setLoading(false);
  }
  };

  const handleNodeClick = (_, node) => {
    setSelectedMetric(node);
    setInsight("");
  };

  // === добавление метрики ===
  const handleAddMetric = async () => {
    if (!selectedMetric) return;

    if (!session?.user?.id) {
    setAuthModalReason("suggestion");
    setAuthModalOpen(true);
    return;
    }

    try {
    const hasQuota = await checkServerQuota("suggestion");

    if (!hasQuota) {
    setCreditsModalMode("insufficient");
    setShowCreditsModal(true);
    return;
    }
    } catch (err) {
    console.error("Suggestion quota check error:", err);
    alert("Не удалось проверить лимит подсказок.");
    return;
    }

    setShowAddModal(true);
    setMetricSuggestions([]);
    setLoadingSuggestions(true);

    try {
      const result = await suggestMetricNames(
        {
          productDescription: JSON.stringify(brief || { raw: description }, null, 2),
          parentMetric: selectedMetric.data.label,
        },
        model
      );

      setMetricSuggestions(result.suggestions);

      // === событие метрики ===
      ymEvent("suggestion");
      await fetchServerQuota();
    } catch (err) {
      console.warn("Не удалось получить подсказки:", err);
    } finally {
      setLoadingSuggestions(false);
    }
  };

  const handleDownloadSvg = async () => {
    if (!session?.user?.id) {
  setAuthModalReason("export_svg");
  setAuthModalOpen(true);
  return;
  }
  
  try {
    if (!nodes?.length) throw new Error("Нет узлов для экспорта");

    const exportNodes = nodes.filter((n) => !n.hidden);

    const pad = 120;

    // bounds по нодам
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;

    exportNodes.forEach((n) => {
      const x = n.position?.x ?? 0;
      const y = n.position?.y ?? 0;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + nodeWidth);
      maxY = Math.max(maxY, y + nodeHeight);
    });

    if (!isFinite(minX)) throw new Error("Не удалось посчитать bounds");

    const width = Math.ceil(maxX - minX + pad * 2);
    const height = Math.ceil(maxY - minY + pad * 2);
    const offsetX = -minX + pad;
    const offsetY = -minY + pad;
    const nodeById = new Map(exportNodes.map((n) => [n.id, n]));
    // Цвета карточек как в MetricTree
    const fillByType = (t) =>
      t === "business"
        ? "#e8f2ff"
        : t === "product"
        ? "#e8ffe8"
        : t === "proxy"
        ? "#f2f2f2"
        : t === "counter"
        ? "#ffe8e8"
        : t === "ops"
        ? "#fff7e5"
        : "#ffffff";

    const escapeXml = (s) =>
      String(s)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&apos;");

    const wrapText = (text, maxChars = 22, maxLines = 4) => {
      const words = String(text || "").split(/\s+/).filter(Boolean);
      const lines = [];
      let line = "";

      for (const w of words) {
        const next = line ? `${line} ${w}` : w;
        if (next.length <= maxChars) {
          line = next;
        } else {
          if (line) lines.push(line);
          line = w;
          if (lines.length >= maxLines) break;
        }
      }
      if (lines.length < maxLines && line) lines.push(line);

      if (lines.length === maxLines && words.length) {
        const last = lines[lines.length - 1];
        if (last.length >= maxChars) {
          lines[lines.length - 1] = last.slice(0, maxChars - 1) + "…";
        }
      }
      return lines;
    };

    // линии как в ReactFlow (тонкие серые)
    const edgeSvg = edges
      .map((e) => {
        const src = nodeById.get(e.source);
        const tgt = nodeById.get(e.target);
        if (!src || !tgt) return "";

        const x1 = (src.position?.x ?? 0) + nodeWidth / 2 + offsetX;
        const y1 = (src.position?.y ?? 0) + nodeHeight / 2 + offsetY;
        const x2 = (tgt.position?.x ?? 0) + nodeWidth / 2 + offsetX;
        const y2 = (tgt.position?.y ?? 0) + nodeHeight / 2 + offsetY;

        const dx = Math.abs(x2 - x1);
        const bend = Math.max(40, dx * 0.15);

        return `<path d="M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${
          y2 - bend
        }, ${x2} ${y2}" />`;
      })
      .join("\n");

    const nodeSvg = exportNodes
      .map((n) => {
        const x = (n.position?.x ?? 0) + offsetX;
        const y = (n.position?.y ?? 0) + offsetY;

        const fill = fillByType(n.type);
        const label = n.data?.label ?? n.data?.name ?? n.id;

        const lines = wrapText(label, 22, 4);
        const lineHeight = 16;
        const startY =
          y + nodeHeight / 2 - ((lines.length - 1) * lineHeight) / 2;

        const text = lines
          .map(
            (ln, i) =>
              `<text x="${x + nodeWidth / 2}" y="${
                startY + i * lineHeight
              }" text-anchor="middle" dominant-baseline="middle" fill="#000">
                ${escapeXml(ln)}
              </text>`
          )
          .join("\n");

        return `
  <g>
    <rect x="${x}" y="${y}" width="${nodeWidth}" height="${nodeHeight}" rx="14" ry="14"
      fill="${fill}" stroke="#ddd" stroke-width="1" />
    ${text}
  </g>`;
      })
      .join("\n");

    const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="100%" height="100%" fill="white"/>
  <g fill="none" stroke="#9ca3af" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
${edgeSvg}
  </g>
  <g font-family="Inter, system-ui, -apple-system, Segoe UI, Roboto, Arial" font-size="14">
${nodeSvg}
  </g>
</svg>`;

    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "metrictree.svg";
    a.click();
    URL.revokeObjectURL(url);

    ymEvent("export_svg");
    openNextStepsModal("export_svg");
  } catch (e) {
    console.error(e);
    alert(e?.message || "Не удалось скачать SVG 😢");
  }
};


const ensureMiroProjectSaved = async () => {
  const payload = {
    description,
    nodes,
    edges,
    treeData,
    brief: brief || null,
    model,
    savedAt: new Date().toISOString(),
  };

  if (activeProjectId) {
    const res = await fetch(`/api/projects/${activeProjectId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: payload }),
    });

    if (!res.ok) {
      throw new Error("Не удалось сохранить проект");
    }

    return activeProjectId;
  }

  const res = await fetch("/api/projects", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "MetricTree — экспорт Miro",
      data: payload,
    }),
  });

  if (!res.ok) {
    throw new Error("Не удалось создать проект");
  }

  const project = await res.json();

  if (!project.id) {
    throw new Error("Сервер не вернул ID проекта");
  }

  setActiveProjectId(project.id);
  setSaveStatus("saved");
  await fetchCloudProjects();

  return project.id;
};


const handleExportToMiro = async () => {
  if (!session?.user?.id) {
  setAuthModalReason("export_miro");
  setAuthModalOpen(true);
  return;
  }
  try {
    if (!treeData || !nodes?.length) {
      alert("Сначала сгенерируйте дерево");
      return;
    }
    const miroProjectId = await ensureMiroProjectSaved();

    const accessRes = await fetch("/api/miro/export-access", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    projectId: miroProjectId,
    nodes,
    edges,
  }),
});

if (!accessRes.ok) {
  throw new Error("Не удалось проверить доступ к Miro");
}

const access = await accessRes.json();

if (!access.allowed) {
  setCreditsModalMode("purchase");
  setShowCreditsModal(true);
  return;
}


    // UI: включаем оверлей
    setMiroExporting(true);
    setMiroExportStatus("Подготовка выгрузки…");
    setMiroExportProgress(10);

    const boardId = prompt(
      "Вставь Miro boardId (значение из URL доски между двумя знаками '/' в конце), "
    );
    if (!boardId) {
      // пользователь отменил — аккуратно закрываем
      setMiroExporting(false);
      setMiroExportStatus("");
      setMiroExportProgress(0);
      return;
    }

    setMiroExportStatus("Отправляю данные в Miro…");
    setMiroExportProgress(35);

    const r = await fetch("/api/miro/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
      boardId,
      projectId: miroProjectId,
      nodes,
      edges,
      options: { nodeWidth, nodeHeight, padding: 300 },
    }),
    });

    const data = await r.json().catch(() => ({}));

    // ✅ НОВОЕ: если не подключены — уводим на OAuth
    if (r.status === 401 && data?.action === "redirect" && data?.redirectUrl) {
      setMiroExportStatus("Нужно подключить Miro — перенаправляю…");
      setMiroExportProgress(20);
      window.location.href = data.redirectUrl; // /api/miro/oauth/start
      return; // важно: дальше не продолжаем
    }

    // теперь можно обновлять статус "создаю элементы"
    setMiroExportStatus("Создаю элементы на доске…");
    setMiroExportProgress(70);

    if (!r.ok) {
      console.error("Miro export error:", data);
      alert("Ошибка экспорта в Miro: " + (data?.error || "unknown"));
      return;
    }

    setMiroExportStatus("Готово! Завершаю…");
    setMiroExportProgress(95);

    ymEvent("export_miro");
    setMiroSuccessBoardId(boardId.trim());

  } catch (e) {
    console.error(e);
    alert("Не удалось экспортировать в Miro 😢");
  } finally {
    // UI: выключаем оверлей
    setMiroExportProgress(100);
    setTimeout(() => {
      setMiroExporting(false);
      setMiroExportStatus("");
      setMiroExportProgress(0);
    }, 250);
  }
};

  const handleConfirmAddMetric = () => {
    if (!selectedMetric || !newMetricName.trim()) return;
    const newId = nanoid(6);
    const color =
      newMetricType === "business"
        ? "#4da3ff"
        : newMetricType === "product"
        ? "#22c55e"
        : newMetricType === "proxy"
        ? "#9ca3af"
        : newMetricType === "counter"
        ? "#f87171"
        : "#fbbf24";

    const newNode = {
      id: newId,
      data: { label: newMetricName },
      position: {
        x: selectedMetric.position.x + Math.random() * 150 - 75,
        y: selectedMetric.position.y + 150,
      },
      type: newMetricType,
      draggable: true,
      style: {
        background: color,
        borderRadius: 12,
        padding: 10,
        border: "1px solid #ccc",
        textAlign: "center",
        cursor: "grab",
        fontSize: 17,
        fontWeight: 500,
        color: "#1c1c1e",

        // ✅ добавь это
        width: nodeWidth,
        height: nodeHeight,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        whiteSpace: "normal",
        wordBreak: "break-word",
        lineHeight: 1.2,  
      },
    };

    setNodes((nds) => [...nds, newNode]);
    setEdges((eds) => [
      ...eds,
      { id: `${selectedMetric.id}-${newId}`, source: selectedMetric.id, target: newId },
    ]);

    // 🔹 обновляем JSON-дерево, чтобы текстовое + мобильное дерево тоже видели новую метрику
    if (treeData) {
      const updatedTree = addNodeToTree(treeData, selectedMetric.id, {
        id: newId,
        name: newMetricName,
        type: newMetricType,
        children: [],
      });
      setTreeData(updatedTree);
    }

    // === событие Яндекса ===
    ymEvent("add_metric");
    setShowAddModal(false);
    setNewMetricName("");
    setNewMetricType("proxy");
  };

  // === редактирование ===
  const handleConfirmEditMetric = () => {
  if (!selectedMetric || !editMetricName.trim()) return;

  // === 1. Обновляем ReactFlow (десктоп)
  setNodes((nds) =>
    nds.map((n) =>
      n.id === selectedMetric.id
        ? {
            ...n,
            data: { ...n.data, label: editMetricName },
            type: editMetricType,
            style: {
              ...n.style,
              background:
                editMetricType === "business"
                  ? "#4da3ff"
                  : editMetricType === "product"
                  ? "#22c55e"
                  : editMetricType === "proxy"
                  ? "#9ca3af"
                  : editMetricType === "counter"
                  ? "#f87171"
                  : "#fbbf24",
            },
          }
        : n
    )
  );

  // === 2. Обновляем правую панель
  setSelectedMetric((prev) =>
    prev ? { ...prev, data: { label: editMetricName }, type: editMetricType } : prev
  );

  // === 3. ОБНОВЛЯЕМ JSON-дерево (мобильная версия)
  if (treeData) {
    const updatedTree = updateNodeInTree(
      treeData,
      selectedMetric.id,
      editMetricName,
      editMetricType
    );
    setTreeData(updatedTree);
  }

  setShowEditModal(false);
  };

  const handleDeleteMetric = (metricId) => {
  const id = metricId || (selectedMetric && selectedMetric.id);
  if (!id) return;

  setNodes((nds) => nds.filter((n) => n.id !== id));
  setEdges((eds) => eds.filter((e) => e.source !== id && e.target !== id));
  setSelectedMetric((prev) => (prev && prev.id === id ? null : prev));

  // обновляем JSON-дерево, чтобы текстовое и мобильное дерево тоже обновились
  if (treeData) {
    const updatedTree = removeNodeFromTree(treeData, id);
    setTreeData(updatedTree);
  }
  };


const handleGenerateMetricDescription = async () => {
  if (!selectedMetric || metricDescriptionLoading) return;

  if (!session?.user?.id) {
    setAuthModalReason("default");
    setAuthModalOpen(true);
    return;
  }

  const metric = nodes.find(
    (n) => n.id === selectedMetric.id
  );

  if (!metric) return;

  // Повторно AI не вызываем, если описание уже есть.
  if (metric.data?.metricDescription) return;

  setMetricDescriptionLoading(true);
  setMetricDescriptionError(null);

  try {
    const quotaRes = await fetch("/api/quota");

    if (!quotaRes.ok) {
      throw new Error("Не удалось проверить AI-кредиты");
    }

    const quota = await quotaRes.json();

    if ((quota?.credits?.left ?? 0) < 1) {
      setCreditsModalMode("insufficient");
      setShowCreditsModal(true);
      return;
    }

    const parentEdge = edges.find(
      (e) => e.target === metric.id
    );

    const parent = parentEdge
      ? nodes.find((n) => n.id === parentEdge.source)
      : null;

    const result = await generateMetricDescription({
      metric: normalizeNode(metric),
      parent: normalizeNode(parent),
      productDescription: brief || { raw: description },
    });

    const metricDescription = result.description;

    
    // Создаём обновлённые данные дерева.
    const updatedNodes = nodes.map((n) =>
      n.id === metric.id
        ? {
            ...n,
            data: {
              ...n.data,
              metricDescription,
            },
          }
        : n
    );

    const addDescription = (node) => {
      if (!node) return node;

      if (node.id === metric.id) {
        return {
          ...node,
          metricDescription,
        };
      }

      return {
        ...node,
        children: node.children?.map(addDescription),
      };
    };

    const updatedTreeData = addDescription(treeData);

    // Обновляем интерфейс.
    setNodes(updatedNodes);
    setTreeData(updatedTreeData);

    setSelectedMetric((prev) =>
      prev?.id === metric.id
        ? {
            ...prev,
            data: {
              ...prev.data,
              metricDescription,
            },
          }
        : prev
    );

    // Сохраняем описание в существующий облачный проект.
    // Для нового дерева пока оставляем локальное сохранение.
    if (activeProjectId) {
      try {
        await handleSaveToCloud({
          updatedNodes,
          updatedTreeData,
        });
      } catch (saveError) {
        console.error("Metric description save error:", saveError);
        setSaveStatus("error");
      }
    } else {
      setSaveStatus("idle");
    }

    await fetchServerQuota();

  } catch (err) {
    console.error("Metric description error:", err);

    setMetricDescriptionError(
      err?.message || "Не удалось получить описание метрики"
    );
  } finally {
    setMetricDescriptionLoading(false);
  }
};



// === Приведение узлов к единому формату для AI ===
function normalizeNode(n) {
  if (!n) return null;
  return {
    id: n.id,
    name: n.data?.label || n.name,
    type: n.type || "proxy",
  };
}


// === Нормализация ответа GPT (эксперименты, инсайты и т.д.) ===
function extractJsonObject(any) {
  // 1) если уже объект
  if (any && typeof any === "object") {
    if (any.hypothesis || any.variant) return any;
    if (any.experiment && typeof any.experiment === "object") return any.experiment;
    if (any.result && typeof any.result === "object") return any.result;
    if (any.data && typeof any.data === "object") return any.data;
    if (any.output && typeof any.output === "object") return any.output;
    if (typeof any.content === "string") return extractJsonObject(any.content);
    return any;
  }

  // 2) если строка
  if (typeof any === "string") {
    const text = any.trim();

    const cleaned = text
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```$/i, "")
      .trim();

    try {
      const parsed = JSON.parse(cleaned);
      return extractJsonObject(parsed);
    } catch (e) {
      const start = cleaned.indexOf("{");
      const end = cleaned.lastIndexOf("}");
      if (start !== -1 && end !== -1 && end > start) {
        try {
          const slice = cleaned.slice(start, end + 1);
          const parsed = JSON.parse(slice);
          return extractJsonObject(parsed);
        } catch (e2) {
          return { error: "Не удалось распарсить JSON", raw: any };
        }
      }
      return { error: "Ответ не JSON", raw: any };
    }
  }

  return { error: "Пустой ответ", raw: any };
}


const pickMetricForInsight = () => {
  if (selectedMetric) return selectedMetric;

  const productMetric = nodes.find((n) => n.type === "product");
  if (productMetric) return productMetric;

  const businessMetric = nodes.find((n) => n.type === "business");
  if (businessMetric) return businessMetric;

  return nodes[0] || null;
};


 // === AI инсайт ===
const handleGetInsight = async (metricArg, forceRegenerate = false) => {
  if (insightLoading) return;

  const metricId = metricArg?.id || selectedMetric?.id;
  const rfMetric = nodes.find(n => n.id === metricId);

  if (!rfMetric) return;

  // Показываем сохранённый результат без AI-запроса
  if (rfMetric.data?.metricInsight && !forceRegenerate) {
    setSelectedMetric(rfMetric);
    setModalInsight(rfMetric.data.metricInsight);
    setInsightPending(false);
    setShowInsightModal(true);
    return;
  }

  if (!session?.user?.id) {
  setAuthModalReason("insight");
  setAuthModalOpen(true);
  return;
  }

  const metric = rfMetric; 
  setSelectedMetric(metric);

  try {
  const hasQuota = await checkServerQuota("insight");

  if (!hasQuota) {
  setCreditsModalMode("insufficient");
  setShowCreditsModal(true);
  return;
  }
  } catch (err) {
  console.error("Insight quota check error:", err);
  alert("Не удалось проверить лимит разборов метрик.");
  return;
  }

  if (isMobile || forceRegenerate) {
  setInsightPending(true);
  setShowInsightModal(true);
  }

  setInsightLoading(true);

  try {
    const parentEdge = edges.find(e => e.target === metric.id);
    const parent = parentEdge
      ? nodes.find(n => n.id === parentEdge.source)
      : null;

    const childrenEdges = edges.filter(e => e.source === metric.id);
    const children = nodes.filter(n =>
      childrenEdges.some(e => e.target === n.id)
    );

    // подсветка
    const idsToHighlight = [
      parent?.id,
      metric.id,
      ...children.map(c => c.id),
    ].filter(Boolean);

    setHighlightedNodes(idsToHighlight);

    const result = await generateMetricInsight(
      {
        productDescription: JSON.stringify(brief || { raw: description }, null, 2),
        metric: normalizeNode(metric),
        parent: normalizeNode(parent),
        children: children.map(normalizeNode),
      },
      model
    );

    if (!isMobile) setShowInsightModal(true);

    setModalInsight(result.insight);
    setInsightPending(false);
    // Сохраняем AI-рекомендации в данных метрики
const metricInsight = result.insight;

const updatedNodes = nodes.map((n) =>
  n.id === metric.id
    ? {
        ...n,
        data: {
          ...n.data,
          metricInsight,
        },
      }
    : n
);

const addInsight = (node) => {
  if (!node) return node;

  if (node.id === metric.id) {
    return {
      ...node,
      metricInsight,
    };
  }

  return {
    ...node,
    children: node.children?.map(addInsight),
  };
};

const updatedTreeData = addInsight(treeData);

setNodes(updatedNodes);
setTreeData(updatedTreeData);

setSelectedMetric((prev) =>
  prev?.id === metric.id
    ? {
        ...prev,
        data: {
          ...prev.data,
          metricInsight,
        },
      }
    : prev
);

// Сохраняем рекомендации в существующий облачный проект
if (activeProjectId) {
  await handleSaveToCloud({
    updatedNodes,
    updatedTreeData,
  });
} else {
  setSaveStatus("idle");
}

    ymEvent("insight");
    await fetchServerQuota();
    // запоминаем, что после инсайта нужно показать форму
    setPendingFeedbackSource("insight");

  } catch (err) {
    setModalInsight("Ошибка 😢\n" + (err?.message || String(err)));
    console.error(err);
    if (!isMobile) setShowInsightModal(true);
    setModalInsight("Ошибка при получении инсайта 😢");
    setInsightPending(false);
  } finally {
    setInsightLoading(false);
    setTimeout(() => setHighlightedNodes([]), 3000);
  }
};

// === Мобильное дерево (с кнопкой сворачивания слева) ===
const renderMobileTree = (node, level = 0) => {
  if (!node) return null;

  const indent = Math.min(20 * Math.log(level + 1), 52);

  const typeLabel =
    node.type === "business"
      ? "Business"
      : node.type === "product"
      ? "Product"
      : node.type === "proxy"
      ? "Proxy"
      : node.type === "counter"
      ? "Counter"
      : node.type === "ops"
      ? "Ops"
      : "Unknown";

  const isCollapsed = collapsedNodes[node.id];
  const hasChildren = Array.isArray(node.children) && node.children.length > 0; // ✅ добавили
  const isTop = priorTopIds.includes(node.id);
  const isAvoid = priorAvoidIds.includes(node.id);
  const isHL = highlightedNodes.includes(node.id);

  return (
    <div
      key={node.id}
      className="relative mb-2"
      style={{ marginLeft: indent }}
      onClick={() => {
        const m = nodes.find((n) => n.id === node.id);
        setSelectedMetric(m);
      }}
    >

      {/* Карточка */}
      <div
  className="border rounded-xl p-3 shadow-sm flex justify-between items-start"
  style={{
    background:
      node.type === "business"
        ? "#e8f2ff"
        : node.type === "product"
        ? "#e8ffe8"
        : node.type === "proxy"
        ? "#f2f2f2"
        : node.type === "counter"
        ? "#ffe8e8"
        : node.type === "ops"
        ? "#fff7e5"
        : "white",

    borderColor: isTop || isHL ? "#34d399" : isAvoid ? "#9ca3af" : "#ddd",
    borderWidth: isTop ? 3 : isHL ? 2 : 1,
    borderStyle: isAvoid ? "dashed" : "solid",
    opacity: isAvoid ? 0.55 : 1,
    boxShadow: isTop
      ? "0 0 10px rgba(52,211,153,0.35)"
      : isHL
      ? "0 0 8px rgba(52,211,153,0.25)"
      : "0 1px 2px rgba(0,0,0,0.06)",
  }}
>

        <div className="flex-1">

          {/* Тип + кнопка слева */}
          <div className="flex items-center gap-2 mb-1">

            {/* ▼/▶ — только если есть дети */}
            {hasChildren && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  toggleCollapse(node.id);
                }}
                className="text-gray-600 text-xs px-1 py-0.5 rounded hover:bg-gray-200"
              >
                {isCollapsed ? "▶" : "▼"}
              </button>
            )}

            {/* Type */}
            <p
              className="text-xs font-medium"
              style={{
                color:
                  node.type === "business"
                    ? "#1e3a8a"
                    : node.type === "product"
                    ? "#166534"
                    : node.type === "proxy"
                    ? "#374151"
                    : node.type === "counter"
                    ? "#b91c1c"
                    : node.type === "ops"
                    ? "#b45309"
                    : "#555",
              }}
            >
              {typeLabel}
            </p>
          </div>

          {/* Название */}
          <p className="font-semibold leading-snug pr-4">{node.name}</p>
        </div>

        {/* Кнопка ⋮ */}
        <button
          onClick={(e) => {
            e.stopPropagation();
            setMobileMenuFor((prev) => (prev === node.id ? null : node.id));
          }}
          className="text-gray-500 px-2 py-1 text-lg leading-none"
        >
          ⋮
        </button>
      </div>

      {/* Меню */}
      {mobileMenuFor === node.id && (
        <div className="absolute top-12 right-2 bg-white border shadow-lg rounded-xl p-2 z-50 w-44">

          <button
            onClick={(e) => {
              e.stopPropagation();
              const m = nodes.find((n) => n.id === node.id);
              setSelectedMetric(m);
              setMobileMenuFor(null);
              handleAddMetric();
            }}
            className="w-full text-left px-3 py-2 hover:bg-gray-100 rounded-lg"
          >
            ➕ Добавить метрику
          </button>

          <button
            onClick={(e) => {
              e.stopPropagation();
              const rfNode = nodes.find((n) => n.id === node.id);
              setSelectedMetric(rfNode);
              setMobileMenuFor(null);
              handleGetInsight(rfNode);
            }}
            className="w-full text-left px-3 py-2 hover:bg-gray-100 rounded-lg"
          >
            💡 Как улучшить
          </button>

           <button
            onClick={(e) => {
            e.stopPropagation();

            const rfNode = nodes.find((n) => n.id === node.id);

            if (!rfNode) return;

            setMobileMenuFor(null);
            handleGenerateExperiment(rfNode);
            }}
            disabled={experimentLoading}
            className="bg-blue-50 text-blue-700 px-3 py-2 rounded-lg hover:bg-blue-100 transition disabled:opacity-50"
            >
            {nodes.find((n) => n.id === node.id)?.data?.metricExperiment
            ? "🧪 Посмотреть эксперимент"
            : "🧪 Эксперимент"}
            </button>
  
          <button
            onClick={(e) => {
              e.stopPropagation();
              const m = nodes.find((n) => n.id === node.id);
              setEditMetricName(m.data.label);
              setEditMetricType(m.type);
              setSelectedMetric(m);
              setShowEditModal(true);
              setMobileMenuFor(null);
            }}
            className="w-full text-left px-3 py-2 hover:bg-gray-100 rounded-lg"
          >
            ✏️ Редактировать
          </button>

          <button
            onClick={(e) => {
              e.stopPropagation();
              handleDeleteMetric(node.id);
              setMobileMenuFor(null);
            }}
            className="w-full text-left px-3 py-2 text-red-600 hover:bg-red-100 rounded-lg"
          >
            🗑 Удалить
          </button>

        </div>
      )}

      {/* Дети — показываются только если не свернуто */}
      {!isCollapsed &&
        node.children?.map((child) => renderMobileTree(child, level + 1))}
    </div>
  );
};

  // === UI ===

  const nextStepsCopy = {
  export_svg: {
    title: "✅ SVG готов",
    subtitle:
      "Дерево скачано как SVG. Его можно вставить в Figma, Miro, презентацию или документацию.",
  },
  export_csv: {
    title: "✅ CSV готов",
    subtitle:
      "CSV скачан. Его можно использовать для таблиц, импорта или дальнейшей обработки дерева.",
  },
  export_miro: {
    title: "✅ Дерево выгружено в Miro",
    subtitle:
      "Дерево уже на доске. Теперь можно перейти от схемы к анализу и действиям.",
  },
};

const currentNextStepsCopy =
  nextStepsCopy[nextStepsSource] || {
    title: "✅ Дерево готово",
    subtitle:
      "Экспорт выполнен. Теперь можно извлечь из дерева больше пользы.",
  };

  return (
    <div className="h-screen flex font-sans bg-[#f5f6fa] text-[#1c1c1e]">
      <div className="flex-1 flex flex-col">
        {/* === Шапка === */}
          <header
          className={`bg-white shadow-sm p-4 flex gap-6 items-start border-b border-gray-100 ${
          (isMobile || isFullscreen) ? "hidden" : ""
          }`}
          >
          <div className="flex flex-col justify-center min-w-[180px]">
          <div className="flex flex-col items-start justify-center min-w-[180px]">
          <img
          src="/metrictree-logo.png"
          alt="MetricTree"
          className="h-12 object-contain mb-1"
          />

          <p className="text-sm text-gray-500">
          Автор: Владимир Павлов
          </p>
          </div>

          <div className="mt-1">
  {/* Социальные ссылки */}
  <div className="flex items-center gap-2">
    <a
      href="https://www.linkedin.com/in/vladimir-pavlov-36995369/"
      target="_blank"
      rel="noopener noreferrer"
      className="text-sm text-blue-600 hover:underline"
    >
      LinkedIn
    </a>

          <span className="text-sm text-gray-400">·</span>

          <a
          href="https://t.me/v_v_pavloff"
          target="_blank"
          rel="noopener noreferrer"
          className="text-sm text-blue-600 hover:underline"
          >
          Telegram
          </a>
          </div>

          
          </div>
          </div>

          <div className="flex-1">
          <h1 className="text-base font-semibold text-gray-900 mb-2">
          AI-генератор дерева метрик продукта
          </h1>

          <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder={`Опишите продукт или сервис. Например: маркетплейс для малого бизнеса, где компании закупают товары для офиса`}
          className="w-full border border-gray-200 rounded-xl p-3 h-24 focus:ring-2 focus:ring-[#ffdd2d] outline-none resize-none text-base"
          />
          </div>

          {error && (
          <div className="mt-2 p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm">
          {error}
          </div>
          )}
  

          <div className="flex flex-col gap-2 self-start">
          <select
          value={model}
           onChange={(e) => {
          setModel(e.target.value);
           ymEvent("model_change");
           }}
            className="border border-gray-200 rounded-xl p-2 text-sm bg-white focus:ring-2 focus:ring-[#ffdd2d] outline-none"
            >
            
            <option value="gpt-4.1">GPT-4.1 (стандартная)</option>
            <option value="gpt-5.5">GPT-5.5 (экспертная)</option>
            <option value="claude-sonnet-4.6">Claude Sonnet 4.6</option>
            <option value="gigachat-3.5">GigaChat 3.5 Ultra</option>
            <option value="yandexgpt-5.1">YandexGPT Pro 5.1</option>
            

            </select>

            <button
             onClick={handleGenerate}
             disabled={loading}
             className="bg-[#ffdd2d] text-black px-5 py-2 rounded-xl hover:brightness-95 disabled:opacity-50 font-medium transition whitespace-nowrap"
            >
           {loading ? "Генерация..." : "Сгенерировать"}
           </button>
          </div>

        </header>

        {/* === Мобильная панель ввода === */}
        {isMobile && (
        <div className="bg-white p-4 border-b border-gray-200 shadow-sm sticky top-0 z-40">

        <div className="flex items-center justify-between gap-2 mb-2">
        <img
        src="/metrictree-logo.png"
        alt="MetricTree"
        className="h-8 w-auto max-w-[100px] object-contain"
        />
      
        <div className="min-w-0">
        {session?.user?.id && (
        <div className="text-xs text-gray-600 truncate">
        {session.user.email}
        </div>
        )}

        {session?.user?.id && (
        <button
        type="button"
        onClick={() => {
        setCreditsModalMode("purchase");
        setShowCreditsModal(true);
        }}
        className="mt-1 text-xs font-medium text-blue-600"
        >
        {creditBalance.left} AI-кредитов · Купить
        </button>
        )}
        </div>


        {session?.user?.id ? (
        <button
        type="button"
        onClick={async () => {
        try {
        const res = await fetch("/api/auth/logout", {
          method: "POST",
        });

        if (!res.ok) {
          throw new Error("Не удалось выйти из аккаунта");
        }

        setSession(null);
        } catch (e) {
        console.error("Logout error:", e);
        alert("Не удалось выйти из аккаунта. Попробуйте ещё раз.");
        }
        }}
        className="shrink-0 bg-white border border-gray-200 px-3 py-2 rounded-lg text-sm"
        >
        Выйти
        </button>
        ) : (
        <button
        type="button"
        onClick={() => setAuthModalOpen(true)}
        className="shrink-0 bg-[#ffdd2d] text-black px-3 py-2 rounded-lg text-sm font-medium"
        >
        Войти / Регистрация
        </button>
        )}

        </div>

        {/* Заголовок мобильной версии */}
        <div className="text-sm font-semibold text-gray-900 mb-3">
          AI-генератор дерева метрик продукта
        </div>

        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Опиши продукт..."
          className="w-full border border-gray-200 rounded-xl p-3 h-24 mb-3 focus:ring-2 focus:ring-[#ffdd2d] outline-none resize-none text-base"
        />

          <select
  value={model}
  onChange={(e) => {
    setModel(e.target.value);
    ymEvent("model_change");
  }}
  className="w-full border border-gray-200 rounded-xl p-2 mb-3 text-sm bg-white focus:ring-2 focus:ring-[#ffdd2d]"
>
<option value="gpt-4.1">GPT-4.1 (стандартная)</option>
<option value="gpt-5.5">GPT-5.5 (экспертная)</option>
<option value="claude-sonnet-4.6">Claude Sonnet 4.6</option>
<option value="gigachat-3.5">GigaChat 3.5 Ultra</option>
<option value="yandexgpt-5.1">YandexGPT Pro 5.1</option>


</select>

<div className="flex flex-col gap-2">
  {/* 1-я строка — главное действие */}
  <button
    onClick={handleGenerate}
    disabled={loading}
    className="w-full bg-[#ffdd2d] text-black px-5 py-3 rounded-xl hover:brightness-95 disabled:opacity-50 font-medium transition text-base"
  >
    {loading ? "Генерация..." : "Сгенерировать дерево"}
  </button>

  {/* 2-я строка — вторичные действия */}
  <div className="flex gap-2">
    <button
      onClick={() => {
        setShowBenefitsModal(true);
        ymEvent("benefits_open");
      }}
      className="bg-gray-100 text-gray-700 border border-gray-200 px-3 py-3 rounded-xl hover:bg-gray-200 font-medium transition text-sm"
    >
      Как это работает
    </button>

    <button
      onClick={handleOpenPrioritization}
      disabled={!treeData || priorLoading}
      className="w-1/2 bg-green-50 text-green-700 px-3 py-3 rounded-xl hover:bg-green-100 disabled:opacity-50 font-medium transition text-sm"
    >
      {priorLoading ? "..." : "Приоритизировать"}
    </button>
  </div>

    {session?.user?.id && (
  <div className="flex gap-2">
  <button
    type="button"
    onClick={() => handleSaveToCloud()}
    disabled={!treeData && (!nodes?.length || !edges?.length)}
    className="w-1/2 bg-black text-white px-3 py-3 rounded-xl disabled:opacity-50 font-medium transition text-sm"
  >
    {saveStatus === "saving"
      ? "Сохранение..."
      : saveStatus === "saved"
      ? "✓ Сохранено"
      : activeProjectId
      ? "Сохранить"
      : "Сохранить проект"}
    </button>

    <button
    type="button"
    onClick={() => {
      if (!session?.user?.id) {
        setAuthModalOpen(true);
        return;
      }

      fetchCloudProjects();
      setShowMobileProjects(true);
    }}
    className="w-1/2 bg-gray-100 text-gray-800 px-3 py-3 rounded-xl font-medium transition text-sm"
    >
    Мои проекты
    </button>
    </div>  
 )}

  </div>
        </div>
        )}

        {/* === Мобильные лимиты === */}
        {isMobile && !session?.user?.id && (
        <div className="px-4 py-3 bg-[#fafafa] border-b border-gray-200 text-[13px] leading-relaxed text-gray-700">
        <div>
        Гостевой режим. Генерация: осталось {getQuotaInfo("generate_tree", 1).left}
        </div>

        <div className="mt-2 font-semibold text-gray-900">
        Новым пользователям — 30 бесплатных AI-кредитов на:
        </div>

        <div className="mt-1 text-gray-600">
        генерацию, разбор и подсказки метрик, приоритизацию и A/B эксперименты.
        </div>

        
        </div>
        )}

        {/* === вкладки === */}
        <div className={`flex flex-col flex-1 bg-[#f5f6fa] ${isMobile ? "pt-0" : ""}`}>
          {false && !isMobile && !isFullscreen && (
          <div className="flex border-b border-gray-200 bg-white">
        
            {!isMobile && (
              <button
                  onClick={() => setActiveTab("visual")}
                  className={`px-4 py-2 font-medium ${
                  activeTab === "visual"
                  ? "border-b-2 border-[#ffdd2d] text-black"
                  : "text-gray-500 hover:text-black"
              }`}
              >
              Визуализация
            </button>
            )}

            {false && !isMobile && (
            <button
            onClick={() => setActiveTab("insight")}
            className={`
            px-4 py-2 font-medium flex items-center gap-2 relative
            ${
            activeTab === "insight"
            ? "border-b-2 border-[#ffdd2d] text-black"
            : "text-yellow-700 hover:text-black"
            }
            ${
            pulseInsightTab && activeTab !== "insight"
            ? "animate-[pulseTab_2s_ease-in-out_infinite]"
            : ""
            }
            `}
            >     
            <span className="text-lg">💡</span>
            Разбор метрики

            <span className="
            ml-1 text-[10px] px-2 py-[2px] rounded-full
            bg-[#ffdd2d] text-black font-semibold
            ">
            AI
            </span>
            </button>
            )}

            {isMobile && (
            <button
             onClick={() => setActiveTab("mobile")}
             className={`px-4 py-2 font-medium ${
              activeTab === "mobile"
                ? "border-b-2 border-[#ffdd2d] text-black"
               : "text-gray-500 hover:text-black"
               }`}
              >
                Мобильное дерево
            </button>
              )}
          </div>
          )}

          {activeTab === "text" && treeData && (
          isMobile ? (
          <div className="m-2 p-3 bg-white rounded-xl border border-gray-200 shadow-sm text-sm leading-relaxed whitespace-pre-wrap">
          {renderTreeText(treeData)}
          </div>
          ) : (
          <div className="m-4 p-4 bg-white rounded-xl border border-gray-200 shadow-sm font-mono text-base whitespace-pre overflow-auto flex-1">
          {renderTreeText(treeData)}
          </div>
          )
          )}


          {activeTab === "visual" && !isMobile && (
          <main
          className={`bg-white ${isFullscreen ? "fixed inset-0 z-[9999]" : "flex-1"}`}
          >
          <div ref={reactFlowWrapperRef} className="w-full h-full relative">
          {/* сюда пойдёт кнопка */}
          
          {isFullscreen && selectedMetric && (
    <div className="absolute top-20 right-4 z-[10000] w-64 rounded-xl bg-white p-3 shadow-2xl border border-gray-200 flex flex-col gap-2">
    <div className="text-sm font-semibold text-gray-800 truncate mb-1">
      {selectedMetric.data.label}
    </div>

    <button
      onClick={() => handleGetInsight()}
      disabled={insightLoading}
      className="bg-[#ffdd2d] text-black px-4 py-2 rounded-lg hover:brightness-95 disabled:opacity-50 font-medium"
    >
      {insightLoading ? "Анализирую..." : "💡 Как улучшить метрику"}
    </button>

    <button
      onClick={() => handleGenerateExperiment()}
      disabled={experimentLoading}
      className="bg-[#ffdd2d] text-black px-4 py-2 rounded-lg hover:brightness-95 disabled:opacity-50 font-medium"
    >
      {experimentLoading
  ? "Генерация…"
  : selectedMetric.data?.metricExperiment
    ? "Посмотреть эксперимент"
    : "Эксперимент"}
    </button>

    <button
      onClick={handleAddMetric}
      className="bg-[#fff9db] text-gray-900 px-3 py-2 rounded-lg hover:bg-[#ffed93] text-sm"
    >
      Добавить метрику
    </button>

    <button
      onClick={() => {
        setEditMetricName(selectedMetric.data.label);
        setEditMetricType(selectedMetric.type || "proxy");
        setShowEditModal(true);
      }}
      className="bg-gray-100 text-gray-700 border border-gray-200 px-3 py-2 rounded-lg hover:bg-gray-200 text-sm"
    >
      Редактировать
    </button>

    <button
      onClick={() => handleDeleteMetric()}
      className="bg-white text-red-600 border border-gray-200 px-3 py-2 rounded-lg hover:bg-red-50 text-sm"
    >
      Удалить метрику
    </button>
    </div>
    )}

          {isFullscreen && (
          <button
          onClick={() => setIsFullscreen(false)}
          className="
          absolute top-4 right-4 z-[10000]
          bg-black text-white px-4 py-2 rounded-xl
          shadow-lg hover:bg-gray-800
          "
          >
          ✕ Выйти
          </button>
          )}
          
          {!treeData && !loading && (
          <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
          <div className="text-center bg-white/95 border border-gray-200 rounded-2xl shadow-sm px-8 py-6 max-w-md">
          <div className="text-xl font-semibold text-gray-900 mb-2">
          Начните с описания продукта ↑
          </div>

          <div className="text-sm text-gray-500">
          Опишите продукт в поле сверху и нажмите «Сгенерировать»
          </div>
          </div>
          </div>
          )}
          
          <ReactFlow
          nodes={visibleNodes}
          nodeTypes={nodeTypes}
          edges={visibleEdges}
          onNodeClick={handleNodeClick}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={(params) => setEdges((eds) => addEdge(params, eds))}
          onInit={setReactFlowInstance}
          minZoom={0.2}
          maxZoom={4}
          >
          <MiniMap pannable zoomable />
          <Background />
          <Controls />
          </ReactFlow>
          </div>
          </main>
          )}

          {activeTab === "insight" && !isMobile && (
          <div className="m-4 p-6 bg-white rounded-xl border border-gray-200 shadow-sm overflow-auto flex-1">
          <h2 className="text-xl font-semibold text-gray-900 mb-2">
          💡 Как улучшать метрики
          </h2>

          <p className="text-gray-700 mb-4">
          Быстрый разбор метрики: что она означает, как влияет на цель,
          какие есть точки роста и какие риски важно контролировать.
          </p>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      
          <div className="p-4 rounded-xl border border-gray-200 bg-gray-50">
          <div className="font-semibold mb-1">Как пользоваться</div>
          <ol className="list-decimal pl-5 text-sm text-gray-700 space-y-1">
          <li>Сгенерируй дерево метрик.</li>
          <li>Кликни на метрику в графе.</li>
          <li>Нажми кнопку <b>«Как улучшить эту метрику?»</b>.</li>
          <li>Выбери идеи и переходи к экспериментам.</li>
          </ol>
          </div>

          <div className="p-4 rounded-xl border border-gray-200 bg-gray-50">
          <div className="font-semibold mb-1">Что ты получишь</div>
          <ul className="list-disc pl-5 text-sm text-gray-700 space-y-1">
          <li>понятное определение метрики</li>
          <li>почему она важна для продукта</li>
          <li>связь с родителем и детьми (причины → эффекты)</li>
          <li>идеи улучшений и гипотез</li>
          <li>риски и контр-метрики</li>
          </ul>
          </div>

          <div className="p-4 rounded-xl border border-gray-200 bg-gray-50">
          <div className="font-semibold mb-1">Когда особенно полезно</div>
          <ul className="list-disc pl-5 text-sm text-gray-700 space-y-1">
          <li>в начале — чтобы быстро структурировать метрики</li>
          <li>перед планированием — чтобы найти точки роста</li>
          <li>при обсуждении в команде — чтобы синхронизировать понимание</li>
          <li>для подготовки экспериментов</li>
          </ul>
          </div>

          <div className="p-4 rounded-xl border border-gray-200 bg-gray-50">
          <div className="font-semibold mb-1">Как читать разбор</div>
          <ul className="list-disc pl-5 text-sm text-gray-700 space-y-1">
          <li><b>Родитель</b> — зачем эта метрика нужна</li>
          <li><b>Дети</b> — за счёт чего можно на неё влиять</li>
          <li><b>Риски</b> — что может ухудшиться при оптимизации</li>
          </ul>
          </div>
          </div>

          <div className="mt-5 p-4 rounded-xl border border-gray-200 bg-white">
          <div className="font-semibold mb-2">Совет</div>
          <p className="text-sm text-gray-700">
          Лучший результат получается, когда у метрики есть родитель и 2–5 дочерних метрик —
          тогда разбор даёт конкретные точки роста и идеи для экспериментов.
          </p>
          </div>
          </div>
          )}
  
          {activeTab === "mobile" && treeData && (
          <div className="p-4 overflow-y-auto flex-1 bg-white">
            {renderMobileTree(treeData)}
          </div>
          )}

        </div>
      </div>

      {/* === Правая панель === */}
{!isMobile && !isFullscreen && (
 <aside className="w-80 min-w-0 shrink-0 h-full min-h-0 overflow-hidden border-l border-gray-200 bg-white p-5 flex flex-col shadow-sm">

    {/* Авторизация — всегда над вкладками */}
    <div className="mb-4 p-3 rounded-xl border border-gray-200 bg-gray-50">
    {session ? (
    <div className="w-full">
    <div className="flex items-center justify-between gap-2">
      <div className="min-w-0 flex-1">
        <div className="text-xs text-gray-500">
          ✅ Вход выполнен
        </div>
        <div className="text-sm font-medium text-gray-900 truncate">
          {session.user?.email}
        </div>
      </div>

      <button
        type="button"
        onClick={async () => {
          try {
            await fetch("/api/auth/logout", {
              method: "POST",
            });
            setSession(null);
          } catch (e) {
            console.error("Logout error:", e);
          }
        }}
        className="shrink-0 text-sm px-3 py-2 rounded-lg bg-white border border-gray-200 hover:bg-gray-100 transition"
      >
        Выйти
      </button>
      </div>

      <div className="mt-3 pt-3 border-t border-gray-200 flex items-center justify-between gap-2">
      <div className="flex items-center gap-2 whitespace-nowrap text-sm">
        <span className="text-gray-600">AI-кредиты:</span>
        <span className="font-bold text-gray-900">
          {creditBalance.left}
        </span>
      </div>

      <button
        type="button"
        onClick={handleAddCreditsClick}
        className="shrink-0 px-3 py-1.5 rounded-lg bg-[#ffdd2d] text-black text-xs font-medium hover:brightness-95 transition"
      >
        + Добавить
      </button>
      <button
      type="button"
      onClick={() => {
      setShowBenefitsModal(true);
      ymEvent("benefits_open");
      }}
      title="Как это работает"
      aria-label="Как это работает"
      className="shrink-0 w-8 h-8 flex items-center justify-center rounded-full border border-gray-200 bg-gray-50 text-gray-600 hover:bg-gray-100 hover:text-black transition font-semibold text-sm"
      >
      ?
      </button>
      </div>
      </div>
    
    ) : (
    <div className="flex items-center justify-between gap-2">
      <div>
        <div className="text-xs text-gray-500">🔒 Гостевой режим</div>
        <div className="text-sm text-gray-700">Синхронизация в облако</div>
      </div>

      <button
        onClick={() => setAuthModalOpen(true)}
        className="text-sm px-3 py-2 rounded-lg bg-[#ffdd2d] text-black hover:brightness-95 transition font-medium"
      >
        Войти
      </button>
    </div>
    )}
    </div>  


    {/* Tabs: Инструменты / Лимиты */}
    <div className="grid grid-cols-[1.4fr_1fr_1fr] gap-2 mb-4">
      <button
        onClick={() => setRightTab("metric")}
        className={`min-w-0 w-full px-1 py-2 rounded-xl text-xs font-medium border transition ${
          rightTab === "metric"
            ? "bg-[#ffdd2d] border-[#ffdd2d] text-black"
            : "bg-white border-gray-200 text-gray-600 hover:bg-gray-50"
        }`}
      >
        Инструменты
      </button>

        <button
    onClick={() => {
    setRightTab("cloud");
    fetchCloudProjects();
    }}
    className={`min-w-0 w-full px-1 py-2 rounded-xl text-xs font-medium border transition ${
    rightTab === "cloud"
      ? "bg-[#ffdd2d] border-[#ffdd2d] text-black"
      : "bg-white border-gray-200 text-gray-600 hover:bg-gray-50"
    }`}
    >
    Проекты
    </button>


      <button
        onClick={() => {
          refreshQuotaView();
          setRightTab("quota");
        }}
        className={`min-w-0 w-full px-1 py-2 rounded-xl text-xs font-medium border transition ${
          rightTab === "quota"
            ? "bg-[#ffdd2d] border-[#ffdd2d] text-black"
            : "bg-white border-gray-200 text-gray-600 hover:bg-gray-50"
        }`}
      >
        Аккаунт
      </button>
    
      
    </div>

    {rightTab === "metric" && (
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pr-1">
    

    {/* Верхние действия */}
    <div className="grid grid-cols-2 gap-2 mb-3">
      <button
        onClick={() => setIsFullscreen(true)}
        className="col-span-2 inline-flex items-center justify-center gap-2 whitespace-nowrap bg-gray-100 text-gray-700 border border-gray-200 px-3 py-2 rounded-xl hover:bg-gray-200 font-medium transition text-sm"
      >
        ⛶ На весь экран
      </button>

      
      {(session || treeData) && (
      <button
        onClick={handleOpenPrioritization}
        disabled={!treeData || priorLoading}
        className="col-span-2 bg-[#FFDF2B] text-gray-900 px-3 py-2 rounded-xl hover:brightness-95 disabled:bg-gray-100 disabled:text-gray-400 disabled:opacity-100 font-medium transition text-sm"
        title="Приоритизировать метрики"
      >
        Приоритизировать метрики
      </button>
      )}
    </div>

    {/* Экспорт/импорт */}
    {(session || treeData) && (
    <div className="grid grid-cols-2 gap-2 mb-5">

      <div ref={downloadMenuRef} className="relative min-w-0">
    <button
    type="button"
    onClick={() => setDownloadMenuOpen((prev) => !prev)}
    disabled={!treeData}
    aria-expanded={downloadMenuOpen}
    className="w-full bg-gray-100 text-gray-700 border border-gray-200 px-3 py-2 rounded-xl hover:bg-gray-200 disabled:opacity-50 font-medium transition text-sm"
    >
    Скачать ▾
    </button>

    {downloadMenuOpen && (
    <div className="absolute top-full left-0 mt-1 w-44 bg-white border border-gray-200 rounded-xl shadow-lg z-50 p-1">
      {[
        { label: "SVG — изображение", action: handleDownloadSvg },
        { label: "CSV — таблица", action: handleDownloadCsv },
        { label: "TXT — текст", action: handleDownloadTxt },
      ].map(({ label, action }) => (
        <button
          key={label}
          type="button"
          onClick={() => {
            setDownloadMenuOpen(false);
            action();
          }}
          className="block w-full text-left px-3 py-2 text-sm text-gray-700 rounded-lg hover:bg-gray-100 transition"
        >
          {label}
        </button>
      ))}
      </div>
      )}
      </div>


      <button
        onClick={handleExportToMiro}
        disabled={!treeData}
        className="w-full bg-gray-100 text-gray-700 border border-gray-200 px-3 py-2 rounded-xl hover:bg-gray-200 disabled:opacity-50 font-medium transition text-sm"
      >
        Экспорт в Miro
      </button>

      <button
    onClick={handleClear}
    className="col-span-2 justify-self-end text-xs text-gray-400 hover:text-red-600 hover:underline transition mt-1"
    title="Очистить всё дерево"
    >
    Очистить дерево
       </button>
    </div>
    )}

    {/* === TAB: МЕТРИКА === */}
        {selectedMetric ? (
      <>
      <div className="border-t border-gray-200 pt-4 mt-1">
      <div className="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-2">
        Выбранная метрика
      </div>

      <h2 className="text-base font-semibold mb-2 text-gray-900 break-words">
              {selectedMetric.data.label}
            </h2>

            {selectedMetric.type && (
            <div className="flex items-center gap-2 mb-4">
            <span
            className={`text-xs font-medium px-2 py-1 rounded-full ${
            selectedMetric.type === "business"
            ? "bg-blue-100 text-blue-700"
            : selectedMetric.type === "product"
            ? "bg-green-100 text-green-700"
            : selectedMetric.type === "proxy"
            ? "bg-gray-100 text-gray-700"
            : selectedMetric.type === "counter"
            ? "bg-red-100 text-red-700"
            : selectedMetric.type === "ops"
            ? "bg-yellow-100 text-yellow-700"
            : "bg-gray-100 text-gray-700"
            }`}
            >
            {selectedMetric.type}
            </span>

            <span className="text-xs text-gray-400">
            • ID: {selectedMetric.id}
            </span>
            </div>
            )}

            
            {/* === Описание метрики === */}
{selectedMetric.data?.metricDescription ? (
  <div className="mb-3 rounded-xl border border-gray-200 bg-gray-50 p-3">
    <div className="mb-2 text-sm font-semibold text-gray-900">
      📖 Что означает метрика
    </div>

    <p className="text-sm leading-relaxed text-gray-700">
      {selectedMetric.data.metricDescription.description}
    </p>

    {selectedMetric.data.metricDescription.formula && (
      <div className="mt-3">
        <div className="mb-1 text-xs font-semibold text-gray-500">
          Формула
        </div>
        <p className="break-words text-sm text-gray-700">
          {selectedMetric.data.metricDescription.formula}
        </p>
      </div>
    )}

    {selectedMetric.data.metricDescription.unit && (
      <div className="mt-3">
        <div className="mb-1 text-xs font-semibold text-gray-500">
          Единица измерения
        </div>
        <p className="text-sm text-gray-700">
          {selectedMetric.data.metricDescription.unit}
        </p>
      </div>
    )}
  </div>
) : (
  <button
    onClick={handleGenerateMetricDescription}
    disabled={metricDescriptionLoading}
    className="mb-3 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm font-medium text-gray-800 transition hover:bg-gray-50 disabled:opacity-50"
  >
    {metricDescriptionLoading
      ? "⏳ Получаем описание..."
      : "📖 Что означает метрика? · 1 кредит"}
  </button>
)}

{metricDescriptionError && (
  <p className="mb-3 text-xs text-red-600">
    {metricDescriptionError}
  </p>
)}


            <button
              onClick={() => handleGetInsight()} // важно: без MouseEvent
              disabled={insightLoading}
              className="w-full bg-[#ffdd2d] text-black px-3 py-3 rounded-xl hover:brightness-95 disabled:opacity-50 transition font-medium text-sm"
              title="Разбор метрики: что измеряет, почему важна, как улучшить, риски и контр-метрики"
            >
              {insightLoading
              ? "Анализирую метрику..."
              : selectedMetric.data?.metricInsight
              ? "💡 Посмотреть рекомендации"
              : "💡 Как улучшить метрику"}
            </button>

            <button
              onClick={() => handleGenerateExperiment()}
              disabled={experimentLoading}
              className="mt-2 w-full bg-gray-100 text-gray-800 border border-gray-200 px-3 py-2 rounded-xl hover:bg-gray-200 disabled:opacity-50 transition font-medium text-sm"
            >
              {experimentLoading
              ? "Генерация…"
              : selectedMetric.data?.metricExperiment
              ? "Посмотреть эксперимент"
              : "Эксперимент"}
            </button>  

            <div className="grid grid-cols-2 gap-2 mt-4 mb-5">
              <button
              onClick={handleAddMetric}
              title="Добавить дочернюю метрику"
              className="bg-[#fff9db] text-[#1c1c1e] rounded-lg px-3 py-2 text-sm hover:bg-[#ffed93] transition"
              >
              Добавить
              </button>

              <button
                onClick={() => {
                  setEditMetricName(selectedMetric.data.label);
                  setEditMetricType(selectedMetric.type || "proxy");
                  setShowEditModal(true);
                }}
                className="bg-gray-100 text-gray-700 border border-gray-200 rounded-lg px-3 py-2 text-sm hover:bg-gray-200 transition"
              >
                Редактировать
              </button>

              <button
              onClick={() => handleDeleteMetric()}
              className="col-span-2 justify-self-start mt-2 text-xs text-red-600 hover:text-red-700 hover:underline transition"
              >
              Удалить метрику
              </button>
            </div>
            </div>
            </>
        ) : (
          <div className="text-sm text-gray-500">
            Выбери метрику в дереве — здесь появятся действия.
          </div>
        )}

        <div className="mt-6 pt-4 border-t border-gray-200">
          <div className="text-xs font-semibold text-gray-500 mb-3">
          Материалы о метриках
          </div>

          <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
          <a href="/product-metrics/" className="text-blue-600 hover:underline">
          Продуктовые метрики
          </a>

          <a href="/product-manager/" className="text-blue-600 hover:underline">
          Продакт-менеджер
          </a>

          <a href="/business-metrics/" className="text-blue-600 hover:underline">
          Бизнес-метрики
          </a>

        <a href="/efficiency-metrics/" className="text-blue-600 hover:underline">
        Метрики эффективности
        </a>

        <a href="/sales-metrics/" className="text-blue-600 hover:underline">
        Метрики продаж
        </a>

        <a href="/marketing-metrics/" className="text-blue-600 hover:underline">
        Метрики маркетинга
        </a>

        <a href="/derevo-metrik/" className="text-blue-600 hover:underline">
        Дерево метрик
        </a>
        <a href="/kpi-tree/" className="text-blue-600 hover:underline">
        Дерево KPI
        </a>

        <a href="/financial-metrics/" className="text-blue-600 hover:underline">
        Финансовые метрики
        </a>

        <a href="/north-star-metric/" className="text-blue-600 hover:underline">
        North Star Metric
        </a>


        </div>

        <div className="mt-4 text-xs text-gray-400">
        <a href="/about/" className="hover:text-gray-600 hover:underline">
        О проекте
        </a>
        <span className="mx-2">·</span>
        <a href="/payment-terms" className="hover:text-gray-600 hover:underline">
        Оплата и условия
        </a>
        <span className="mx-2">·</span>
        <span>© 2026 MetricTree</span>
        </div> 
        </div>
      </div>
    )}

    {/* === TAB: ЛИМИТЫ === */}
    {rightTab === "quota" && (
    <div className="p-3 bg-gray-50 rounded-lg border border-gray-200 max-h-[calc(100vh-250px)] overflow-y-auto overscroll-contain">
    {!session?.user?.id ? (
      
      <>
    
    <h3 className="text-sm font-semibold mb-2 text-gray-700">
    Гостевой режим
    </h3>

    <QuotaLine
    label="Генерация"
    info={getQuotaInfo("generate_tree", 1)}
    />

    <div className="mt-4 border-t border-gray-200 pt-3">
    <p className="text-sm font-medium text-gray-800 mb-2">
    После регистрации или входа доступны:
    </p>

    <p className="text-sm font-semibold text-gray-900 mb-3">
    Новым пользователям — 30 бесплатных AI-кредитов на:
    </p>

    <ul className="space-y-2 text-sm text-gray-700">
    {[
      "Генерацию",
      "Разбор метрик",
      "Подсказки метрик",
      "Приоритизацию",
      "A/B эксперименты",
    ].map((item) => (
      <li key={item} className="flex items-center gap-2">
        <span className="text-green-600 font-semibold">✓</span>
        <span>{item}</span>
      </li>
    ))}
    </ul>
    </div>

    <p className="mt-4 text-xs text-gray-500">
    Зарегистрируйтесь или войдите, чтобы продолжить работу с MetricTree.
    </p>

    </>

    ) : (
      <>
        <h3 className="text-sm font-semibold mb-2 text-gray-700">
          Лимиты аккаунта
        </h3>

        <div
        className={`mb-3 p-3 rounded-xl border bg-gray-50 transition-all duration-300 ${
        highlightCreditPack
        ? "border-yellow-400 ring-2 ring-yellow-300"
        : "border-gray-200"
        }`}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
             
              <div className="text-sm font-semibold text-gray-900">
              Пакет AI-кредитов
              </div>
              <div className="text-xs text-gray-500 mt-1">
              300 кредитов без ограничения срока действия
              </div>
            
            </div>
            <div className="text-sm font-semibold whitespace-nowrap">
              490 ₽
            </div>
          </div>
          <button
          type="button"
          onClick={() => {
          setCreditsModalMode("purchase");
          setShowCreditsModal(true);
          }}
          className="mt-3 w-full bg-[#ffdd2d] text-black px-3 py-2 rounded-lg hover:brightness-95 transition font-medium text-sm"
          >
          Купить 300 кредитов — 490 ₽
          </button>
        </div>

  {/* === Реферальная программа === */}
<div className="mt-5 border-t border-gray-200 pt-4">
  <h3 className="text-sm font-semibold text-gray-900 mb-2">
    Приглашайте друзей — получайте AI-кредиты
  </h3>

  <p className="text-xs text-gray-600 mb-3">
    Получайте 100 AI-кредитов за каждого друга,
    зарегистрировавшегося по вашей ссылке.
    Ваш друг получит 80 AI-кредитов вместо 30.
  </p>

  {referralLoading ? (
    <p className="text-xs text-gray-500">Загрузка...</p>
  ) : referralError ? (
    <p className="text-xs text-red-600">{referralError}</p>
  ) : referralData ? (
    <div className="space-y-3">
      <div>
        <label className="block text-xs text-gray-500 mb-1">
          Ваша ссылка для приглашения
        </label>
        <div className="flex gap-2">
          <input
            readOnly
            value={referralData.referralLink}
            className="min-w-0 flex-1 border border-gray-200 rounded-lg px-2 py-2 text-xs bg-gray-50"
          />
          <button
            type="button"
            onClick={() =>
              navigator.clipboard.writeText(referralData.referralLink)
                .then(() => alert("Ссылка скопирована"))
                .catch(() => alert("Не удалось скопировать ссылку"))
            }
            className="bg-[#ffdd2d] text-black px-3 py-2 rounded-lg text-xs font-medium hover:brightness-95"
          >
            Копировать
          </button>
        </div>
      </div>

      <div>
        <label className="block text-xs text-gray-500 mb-1">
          Ваш реферальный код
        </label>
        <div className="flex gap-2">
          <input
            readOnly
            value={referralData.referralCode}
            className="min-w-0 flex-1 border border-gray-200 rounded-lg px-2 py-2 text-xs bg-gray-50"
          />
          <button
            type="button"
            onClick={() =>
              navigator.clipboard.writeText(referralData.referralCode)
                .then(() => alert("Код скопирован"))
                .catch(() => alert("Не удалось скопировать код"))
            }
            className="border border-gray-200 text-gray-700 px-3 py-2 rounded-lg text-xs font-medium hover:bg-gray-100"
          >
            Копировать
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="bg-gray-50 rounded-xl p-3">
          <div className="text-xl font-semibold text-gray-900">
            {referralData.activatedCount}
          </div>
          <div className="text-xs text-gray-500">
            Приглашено друзей
          </div>
        </div>

        <div className="bg-gray-50 rounded-xl p-3">
          <div className="text-xl font-semibold text-gray-900">
            +{referralData.earnedCredits}
          </div>
          <div className="text-xs text-gray-500">
            Заработано AI-кредитов
          </div>
        </div>
      </div>
    </div>
  ) : null}
  </div>

        {true && (
        <div className="mt-5 border-t border-gray-200 pt-4">
  <h3 className="text-sm font-semibold text-gray-700 mb-3">
    Экспорт в Miro
  </h3>

  {miroPurchasesLoading ? (
    <p className="text-xs text-gray-500">Загрузка покупок...</p>
  ) : miroPurchasesError ? (
    <p className="text-xs text-red-600">{miroPurchasesError}</p>
  ) : (
    <>
      <div className="p-3 rounded-xl border border-gray-200 bg-gray-50">
        <div className="text-sm font-medium text-gray-900">
          Безлимитный экспорт
        </div>
        <div className={`text-xs mt-1 ${
          miroPurchases.lifetimeAccess
            ? "text-green-700"
            : "text-gray-500"
        }`}>
          {miroPurchases.lifetimeAccess
            ? "✓ Активен бессрочно"
            : "Не приобретён"}
        </div>
      </div>

      {miroPurchases.purchases.length > 0 && (
        <div className="mt-3">
          <div className="text-sm font-medium text-gray-900 mb-2">
            Оплаченные экспорты
          </div>

          <div className="space-y-2">
            {miroPurchases.purchases.map((purchase) => (
              <div
                key={purchase.id}
                className="p-3 rounded-xl border border-gray-200 bg-white"
              >
                <div className="text-sm font-medium text-gray-900 break-words">
                  {purchase.projectName}
                </div>

                <div className="text-xs text-gray-500 mt-1">
                  {new Date(purchase.purchasedAt).toLocaleDateString("ru-RU")}
                </div>

                <div className={`text-xs mt-2 ${
                  purchase.exportAvailable
                    ? "text-green-700"
                    : "text-amber-700"
                }`}>
                  {purchase.exportAvailable
                    ? "✓ Экспорт доступен"
                    : "Дерево изменено или удалено"}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {!miroPurchases.lifetimeAccess &&
        miroPurchases.purchases.length === 0 && (
          <p className="text-xs text-gray-500 mt-3">
            Оплаченных экспортов пока нет.
          </p>
        )}
    </>
  )}
</div>
)}
      </>
    )}
    </div>
    )}

    {rightTab === "cloud" && (
     <div className="flex flex-col gap-3 min-w-0 w-full overflow-x-hidden">

          <button
        onClick={handleSaveToCloud}
        disabled={!treeData && (!nodes?.length || !edges?.length)}
        className="w-full bg-black text-white px-4 py-2 rounded-xl hover:bg-gray-800 disabled:opacity-50 transition text-sm font-medium"
        title={!session ? "Войдите, чтобы сохранять в облако" : "Сохранить проект"}
      >
        💾 Сохранить в облако
      </button>

      <button
        onClick={() => handleSaveToCloud({ forceNew: true })}
        disabled={!treeData && (!nodes?.length || !edges?.length)}
        className="w-full px-3 py-2 rounded-xl bg-white border border-gray-200 hover:bg-gray-100 disabled:opacity-50 transition text-sm font-medium"
        title="Сохранить как новый проект"
      >
        ➕ Сохранить как новый проект
      </button>


    {!session ? (
      <div className="p-3 bg-gray-50 rounded-xl border border-gray-200">
        <div className="text-sm text-gray-700 mb-2">
          Войдите, чтобы видеть проекты в облаке.
        </div>
        <button
          onClick={() => setAuthModalOpen(true)}
          className="w-full bg-[#ffdd2d] text-black px-3 py-2 rounded-lg hover:brightness-95 transition font-medium text-sm"
        >
          Войти
        </button>
      </div>
    ) : (
      <>
        <div className="flex items-center justify-between">
          <div className="text-sm font-semibold text-gray-900">Мои проекты</div>
          <button
            onClick={fetchCloudProjects}
            className="text-xs px-2 py-1 rounded-lg bg-white border border-gray-200 hover:bg-gray-100 transition"
          >
            Обновить
          </button>
        </div>

        {cloudError ? (
          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm">
            {cloudError}
          </div>
        ) : null}

        {cloudLoading ? (
          <div className="text-sm text-gray-500">Загрузка…</div>
        ) : cloudProjects.length === 0 ? (
          <div className="p-3 bg-gray-50 rounded-xl border border-gray-200 text-sm text-gray-600">
            Пока нет сохранённых проектов. Нажмите “Сохранить в облако”.
          </div>
        ) : (
          <div className="space-y-2">
            {cloudProjects.map((p) => (
              <div
                key={p.id}
                className="p-3 bg-white rounded-xl border border-gray-200"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-gray-900 truncate">
                      {p.name}
                    </div>
                    <div className="text-xs text-gray-500">
                      Обновлён: {new Date(p.updated_at || p.created_at).toLocaleString()}
                    </div>
                  </div>

                  <div className="flex gap-2">
                    <button
                      onClick={() => openCloudProject(p.id)}
                      className="text-xs px-2 py-1 rounded-lg bg-[#ffdd2d] text-black hover:brightness-95 transition font-medium"
                    >
                      Открыть
                    </button>
                    <button
                      onClick={() => deleteCloudProject(p.id)}
                      className="text-xs px-2 py-1 rounded-lg bg-red-50 text-red-700 hover:bg-red-100 transition"
                    >
                      Удалить
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </>
    )}
  </div>
  )}

  </aside>
  )}


  {isMobile && showMobileProjects && (
  <div className="fixed inset-0 z-[10000] bg-black/40 flex items-end">
    <div className="bg-white w-full max-h-[80vh] rounded-t-2xl shadow-xl flex flex-col">

      <div className="flex items-center justify-between p-4 border-b border-gray-200">
        <div className="text-base font-semibold text-gray-900">
          Мои проекты
        </div>

        <button
          type="button"
          onClick={() => setShowMobileProjects(false)}
          className="text-gray-500 text-xl px-2"
        >
          ✕
        </button>
      </div>

      <div className="p-4 overflow-y-auto">

        <button
        type="button"
        onClick={async () => {
        await handleSaveToCloud({ forceNew: true });
        await fetchCloudProjects();
        }}
        disabled={!treeData && (!nodes?.length || !edges?.length)}
        className="w-full mb-4 bg-black text-white px-4 py-3 rounded-xl disabled:opacity-50 text-sm font-medium"
        >
        + Сохранить как новый проект
        </button>



        {cloudError && (
          <div className="mb-3 p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm">
            {cloudError}
          </div>
        )}

        {cloudLoading ? (
          <div className="text-sm text-gray-500">
            Загрузка…
          </div>
        ) : cloudProjects.length === 0 ? (
          <div className="p-3 bg-gray-50 rounded-xl border border-gray-200 text-sm text-gray-600">
            Пока нет сохранённых проектов.
          </div>
        ) : (
          <div className="space-y-2">
            {cloudProjects.map((p) => (
              <div
                key={p.id}
                className="p-3 bg-white rounded-xl border border-gray-200"
              >
                <div className="text-sm font-medium text-gray-900 mb-1">
                  {p.name}
                </div>

                <div className="text-xs text-gray-500 mb-3">
                  Обновлён:{" "}
                  {new Date(
                    p.updated_at || p.created_at
                  ).toLocaleString()}
                </div>

                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      await openCloudProject(p.id);
                      setShowMobileProjects(false);
                    }}
                    className="flex-1 bg-[#ffdd2d] text-black px-3 py-2 rounded-lg text-sm font-medium"
                  >
                    Открыть
                  </button>

                  <button
                    type="button"
                    onClick={() => deleteCloudProject(p.id)}
                    className="px-3 py-2 rounded-lg bg-red-50 text-red-700 text-sm"
                  >
                    Удалить
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

      </div>
    </div>
    </div>
    )}


      {/* === Модалка: Добавить === */}
      {showAddModal && (
        <div className="fixed inset-0 bg-black bg-opacity-30 flex items-center justify-center z-[10001]">
          <div className="bg-white rounded-xl shadow-xl p-6 w-[400px] transition-all">
            <h3 className="text-lg font-semibold mb-4">Добавить метрику</h3>

            <label className="block text-sm text-gray-700 mb-1">Название</label>
            <input
              type="text"
              value={newMetricName}
              onChange={(e) => setNewMetricName(e.target.value)}
              className="w-full border border-gray-300 rounded-lg p-2 mb-3 focus:ring-2 focus:ring-[#ffdd2d] outline-none"
              placeholder="Например, Конверсия в оплату"
            />

            {loadingSuggestions ? (
              <p className="text-gray-400 text-sm mb-2 animate-pulse">
                Генерация подсказок...
              </p>
            ) : metricSuggestions.length > 0 ? (
              <div className="flex flex-wrap gap-2 mb-3">
                {metricSuggestions.map((s, i) => (
                  <button
                    key={i}
                    onClick={() => setNewMetricName(s)}
                    className="px-2 py-1 text-sm bg-gray-100 hover:bg-gray-200 rounded-lg text-gray-700 transition"
                  >
                    {s}
                  </button>
                ))}
              </div>
            ) : null}

            <label className="block text-sm text-gray-700 mb-1">Тип метрики</label>
            <select
              value={newMetricType}
              onChange={(e) => setNewMetricType(e.target.value)}
              className="w-full border border-gray-300 rounded-lg p-2 mb-5 focus:ring-2 focus:ring-[#ffdd2d] outline-none"
            >
              <option value="business">Business</option>
              <option value="product">Product</option>
              <option value="proxy">Proxy</option>
              <option value="counter">Counter</option>
              <option value="ops">Ops</option>
            </select>

            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowAddModal(false)}
                className="px-4 py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700"
              >
                Отмена
              </button>
              <button
                onClick={handleConfirmAddMetric}
                className="px-4 py-2 rounded-lg bg-[#ffdd2d] text-black hover:brightness-95 font-medium"
              >
                Добавить
              </button>
            </div>
          </div>
        </div>
      )}

{showFeedbackModal && (
  <div className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-[10000] backdrop-blur-sm">
    <div className="bg-white rounded-2xl shadow-2xl p-7 w-[720px] max-w-[92vw] max-h-[85vh] overflow-y-auto">
      {!feedbackSubmitted ? (
        <>
          <h3 className="text-xl font-semibold mb-2 text-gray-900">
          {currentFeedbackMeta.title}
          </h3>

          <p className="text-sm text-gray-600 mb-5">
          {currentFeedbackMeta.subtitle}
          </p>

          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-900 mb-2">
                1. Для какой задачи ты использовал MetricTree? <span className="text-red-500">*</span>
              </label>
              <textarea
                value={feedbackForm.task}
                onChange={(e) => updateFeedbackField("task", e.target.value)}
                placeholder="Свободный ответ"
                className="w-full border border-gray-300 rounded-xl p-3 min-h-[96px] focus:ring-2 focus:ring-[#ffdd2d] outline-none resize-none"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-900 mb-2">
                {feedbackSource === "generate_tree"
                ? "2. Что побудило бы вас снова воспользоваться MetricTree?"
                : "2. Что ты будешь делать с этим деревом дальше?"}
                <span className="text-red-500">*</span>
              </label>
              <textarea
              value={
              feedbackSource === "generate_tree"
              ? feedbackForm.returnReason
              : feedbackForm.nextStep
              }
              onChange={(e) =>
              updateFeedbackField(
              feedbackSource === "generate_tree" ? "returnReason" : "nextStep",
              e.target.value
              )
              }
              placeholder={
              feedbackSource === "generate_tree"
              ? "Например: новые функции, больше AI-кредитов, интеграции..."
              : "Например: обсужу с командой, загружу в Miro, соберу dashboard..."
              }
                className="w-full border border-gray-300 rounded-xl p-3 min-h-[96px] focus:ring-2 focus:ring-[#ffdd2d] outline-none resize-none"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-900 mb-2">
                {feedbackSource === "generate_tree"
                ? "3. Насколько полезным оказалось созданное дерево метрик?"
                : "3. Насколько вероятно, что ты снова воспользуешься этим инструментом?"}
                <span className="text-gray-400 text-xs ml-2">(опционально)</span>
              </label>

              <div className="flex gap-2 flex-wrap">
                {[1, 2, 3, 4, 5].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() =>
                    updateFeedbackField(
                    feedbackSource === "generate_tree" ? "usefulness" : "reuseScore",
                    String(n)
                    )
                    }
                    className={`w-11 h-11 rounded-xl border text-sm font-medium transition ${
                      (feedbackSource === "generate_tree"
                      ? feedbackForm.usefulness
                      : feedbackForm.reuseScore) === String(n)
                        ? "bg-[#ffdd2d] border-[#ffdd2d] text-black"
                        : "bg-white border-gray-300 text-gray-700 hover:bg-gray-50"
                    }`}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>

            {feedbackSource === "generate_tree" && (
            <div>
            <label className="block text-sm font-medium text-gray-900 mb-2">
            4. За какую дополнительную возможность MetricTree вы были бы готовы заплатить?
            <span className="text-gray-400 text-xs ml-2">
            (необязательно)
            </span>
            </label>

            <textarea
            value={feedbackForm.paidFeature}
            onChange={(e) => updateFeedbackField("paidFeature", e.target.value)}
            placeholder="Например: интеграции, AI-анализ, экспорт или другая функция. Можно написать «ни за какую»."
            className="w-full border border-gray-300 rounded-xl p-3 min-h-[96px] focus:ring-2 focus:ring-[#ffdd2d] outline-none resize-none"
            />
            </div>
            )}
            <div>
              <label className="block text-sm font-medium text-gray-900 mb-2">
                {feedbackSource === "generate_tree" ? "5." : "4."} Можно ли связаться с тобой, чтобы задать пару вопросов? <span className="text-gray-400 text-xs ml-2">(опционально)</span>
              </label>
              <input
                type="text"
                value={feedbackForm.contact}
                onChange={(e) => updateFeedbackField("contact", e.target.value)}
                placeholder="Email или Telegram"
                className="w-full border border-gray-300 rounded-xl p-3 focus:ring-2 focus:ring-[#ffdd2d] outline-none"
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 mt-6">
            <button
              onClick={() => setShowFeedbackModal(false)}
              className="px-4 py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700"
            >
              Закрыть
            </button>

            <button
            onClick={handleSubmitFeedback}
            disabled={feedbackSubmitting}
            className="px-5 py-2 rounded-lg bg-[#ffdd2d] text-black hover:brightness-95 font-medium disabled:opacity-50"
            >
            {feedbackSubmitting ? "Отправляю..." : "Отправить"}
            </button>
          </div>
        </>
      ) : (
        <div className="text-center py-6">
          <div className="text-2xl mb-3">🙏</div>
          <h3 className="text-xl font-semibold mb-2 text-gray-900">
            Спасибо за ответы
          </h3>
          <p className="text-sm text-gray-600 mb-5">
            Это очень помогает улучшать MetricTree.
          </p>

          <button
            onClick={() => setShowFeedbackModal(false)}
            className="px-5 py-2 bg-[#ffdd2d] text-black rounded-lg hover:brightness-95 font-medium"
          >
            Закрыть
          </button>
        </div>
      )}
    </div>
  </div>
)}



      {/* === Модалка: Приоритизация метрик === */}
{showPriorModal && (
  <div className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-50 backdrop-blur-sm">
    <div className="bg-white rounded-2xl shadow-2xl p-7 w-[720px] max-w-[92vw] max-h-[85vh] overflow-y-auto relative">

      <h3 className="text-xl font-semibold mb-4 text-gray-900">
        🔝 Приоритизация метрик
      </h3>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-4">
        <div>
          <label className="block text-sm text-gray-700 mb-1">Стадия продукта</label>
          <select
            value={priorStage}
            onChange={(e) => setPriorStage(e.target.value)}
            className="w-full border border-gray-300 rounded-lg p-2 focus:ring-2 focus:ring-[#ffdd2d] outline-none"
          >
            <option value="MVP">MVP</option>
            <option value="Growth">Growth</option>
            <option value="Scale">Scale</option>
          </select>
        </div>

        <div>
          <label className="block text-sm text-gray-700 mb-1">Основная цель</label>
          <select
            value={priorGoal}
            onChange={(e) => setPriorGoal(e.target.value)}
            className="w-full border border-gray-300 rounded-lg p-2 focus:ring-2 focus:ring-[#ffdd2d] outline-none"
          >
            <option value="activation">Активация</option>
            <option value="retention">Удержание</option>
            <option value="revenue">Выручка</option>
          </select>
        </div>
      </div>

      <div className="flex gap-2 justify-end mb-4">
        <button
          onClick={handleRunPrioritization}
          disabled={priorLoading}
          className="px-4 py-2 rounded-lg bg-[#ffdd2d] text-black hover:brightness-95 font-medium disabled:opacity-50"
        >
          {priorLoading ? "Думаю..." : "Запустить"}
        </button>
      </div>

      {priorResult && (
        <div className="space-y-4">
          <div className="p-4 rounded-xl border border-gray-200 bg-gray-50">
            <div className="font-semibold mb-2">ТОП-метрики (подсвечены)</div>
            <ul className="list-disc pl-5 text-sm text-gray-800 space-y-1">
              {(priorResult.topMetrics || []).map((m, idx) => (
                <li key={idx}>
                  <span className="font-medium">{metricNameById(m.id)}</span>

                  {m.reason ? ` — ${m.reason}` : ""}
                </li>
              ))}
            </ul>
          </div>

          <div className="p-4 rounded-xl border border-gray-200 bg-gray-50">
            <div className="font-semibold mb-2">Не приоритизировать сейчас (приглушены)</div>
            <ul className="list-disc pl-5 text-sm text-gray-800 space-y-1">
              {(priorResult.avoidMetrics || []).map((m, idx) => (
                <li key={idx}>
                  <span className="font-medium">{metricNameById(m.id)}</span>

                  {m.reason ? ` — ${m.reason}` : ""}
                </li>
              ))}
            </ul>
          </div>

          {priorResult.summary && (
            <div className="p-4 rounded-xl border border-gray-200 bg-white">
              <div className="font-semibold mb-2">Резюме</div>
              <p className="text-sm text-gray-800 whitespace-pre-wrap">
                {priorResult.summary}
              </p>
            </div>
          )}

          <p className="text-xs text-gray-500">
            Подсказка: зелёная рамка = фокус на 2–4 недели, серые = не тратить время сейчас.
          </p>
        </div>
      )}
      <div className="flex justify-end mt-6">
  <button
    onClick={() => setShowPriorModal(false)}
    className="px-5 py-2 bg-[#ffdd2d] text-black rounded-lg hover:brightness-95 transition font-medium"
  >
    Закрыть
  </button>
</div>
    </div>
  </div>
)}


{miroSuccessBoardId && (
  <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/40 p-4">
    <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl">
      <div className="mb-3 text-xl font-semibold text-gray-900">
        ✅ Дерево выгружено в Miro
      </div>

      <p className="mb-6 text-sm text-gray-600">
        Дерево добавлено на выбранную доску.
        Теперь можно продолжить работу в Miro.
      </p>

      <div className="flex flex-wrap justify-end gap-3">
        <button
          type="button"
          onClick={() => setMiroSuccessBoardId(null)}
          className="rounded-lg bg-gray-100 px-4 py-2 text-sm text-gray-700 hover:bg-gray-200"
        >
          Закрыть
        </button>

        <a
          href={`https://miro.com/app/board/${encodeURIComponent(miroSuccessBoardId)}/`}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => setMiroSuccessBoardId(null)}
          className="rounded-lg bg-[#ffdd2d] px-4 py-2 text-sm font-medium text-black hover:brightness-95"
        >
          Открыть в Miro ↗
        </a>
      </div>
    </div>
  </div>
)}

{/* === Модалка: Что дальше после экспорта === */}
{showNextStepsModal && (
  <div className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-[10000] backdrop-blur-sm">
    <div className="bg-white rounded-2xl shadow-2xl p-7 w-[520px] max-w-[92vw] max-h-[85vh] overflow-y-auto">
      <h3 className="text-xl font-semibold mb-2 text-gray-900">
      {currentNextStepsCopy.title}
      </h3>

      <p className="text-sm text-gray-600 mb-5">
      {currentNextStepsCopy.subtitle}
      </p>

      <div className="space-y-3">
      <button
      onClick={() => {
      setShowNextStepsModal(false);

      if (selectedMetric) {
        handleGetInsight(selectedMetric);
      } else {
        if (isMobile) {
          alert("Выберите любую метрику в дереве — и я подскажу, как её улучшить");
        } else {
          setActiveTab("visual");
          alert("Выберите метрику в дереве — и я подскажу, как её улучшить");
        }
      }

      ymEvent("next_steps_insight");
      }}
      className="w-full text-left p-4 rounded-xl border border-[#ffdd2d] bg-[#ffdd2d] hover:brightness-95 transition shadow-sm"
      >
      <div className="font-semibold text-gray-900 mb-1">
      💡 Найти точку роста
      </div>
      <div className="text-sm text-gray-800">
      Разобрать выбранную метрику и понять, как её улучшить.
      </div>
      </button>

      <button
      onClick={() => {
      setShowNextStepsModal(false);

      const metric = pickMetricForInsight();

      if (metric) {
      setSelectedMetric(metric);
      handleGetInsight(metric);
      } else {
      alert("Сначала сгенерируйте дерево метрик 🙂");
      }

      ymEvent("next_steps_insight");
      }}


      disabled={!treeData || priorLoading}
      className="w-full text-left p-4 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 disabled:opacity-50 transition"
      >
      <div className="font-semibold text-gray-900 mb-1">
      🔝 Выбрать 2–3 метрики для фокуса
      </div>
      <div className="text-sm text-gray-700">
      Понять, на каких метриках стоит сфокусироваться в ближайшие недели.
      </div>
      </button>

      <button
      
      onClick={() => {
      setShowNextStepsModal(false);

      if (selectedMetric) {
      handleGenerateExperiment();
      } else {
      if (isMobile) {
      alert("Выберите метрику в дереве, затем откройте меню ⋮ и нажмите «Эксперимент»");
      } else {
      setActiveTab("visual");
      alert("Сначала выберите метрику в дереве, затем нажмите «Эксперимент»");
      }
      }

      ymEvent("next_steps_experiment");
      }}


      className="w-full text-left p-4 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 transition"
      >
      <div className="font-semibold text-gray-900 mb-1">
      🧪 Превратить метрику в эксперимент
      </div>
      <div className="text-sm text-gray-700">
      Получить гипотезу, вариант, метрики успеха и guardrails.
      </div>
      </button>
      </div>

      <div className="flex justify-end gap-2 mt-6">
        <button
          onClick={() => setShowNextStepsModal(false)}
          className="px-4 py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700"
        >
          Закрыть
        </button>
      </div>
    </div>
  </div>
)}


{/* === Модалка: Оплата экспорта в Miro === */}
{false && showMiroPaywall && (
  <div
    className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-50 backdrop-blur-sm"
    onClick={() => setShowMiroPaywall(false)}
  >
    <div
      className="bg-white rounded-2xl shadow-2xl p-7 w-[480px] max-w-[92vw] max-h-[85vh] overflow-y-auto relative"
      onClick={(e) => e.stopPropagation()}
      role="dialog"
      aria-modal="true"
      aria-labelledby="miro-paywall-title"
    >
      <button
        type="button"
        onClick={() => setShowMiroPaywall(false)}
        className="absolute top-4 right-5 text-gray-400 hover:text-gray-700 text-2xl"
        aria-label="Закрыть"
      >
        ×
      </button>

      <h3
        id="miro-paywall-title"
        className="text-xl font-semibold text-gray-900 mb-2"
      >
        Экспорт в Miro
      </h3>
      {/*
      <p className="text-sm text-gray-600 mb-6">
        Выберите подходящий вариант экспорта дерева метрик.
      </p>
      */}
      <div className="space-y-3">
        {/*
        <div className="border border-gray-200 rounded-xl p-4">
          <div className="font-semibold text-gray-900">
            Одно дерево — 99 ₽
          </div>
          <p className="text-sm text-gray-600 mt-1 mb-4">
            Неограниченное количество повторных экспортов
            оплаченной версии дерева.
          </p>
          <button
            type="button"
            disabled={!miroPaywallProjectId}
            onClick={async () => {
              setShowMiroPaywall(false);
              await handleBuyMiroExport(miroPaywallProjectId);
            }}
            className="w-full bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-lg py-2.5 font-medium"
          >
            Экспортировать за 99 ₽
          </button>
        </div>*/}

        <div className="border border-gray-200 rounded-xl p-4">
          <div className="font-semibold text-gray-900">
            Pro — 490 ₽
          </div>
          <p className="text-sm text-gray-600 mt-1 mb-4">
            300 AI-кредитов и бессрочный безлимитный
            экспорт любых деревьев в Miro.
          </p>
          <button
            type="button"
            onClick={async () => {
              setShowMiroPaywall(false);
              await handleBuyPro();
            }}
            className="w-full bg-gray-900 hover:bg-gray-800 text-white rounded-lg py-2.5 font-medium"
          >
            Купить Pro за 490 ₽
          </button>
        </div>
      </div>

      <button
        type="button"
        onClick={() => setShowMiroPaywall(false)}
        className="w-full mt-4 text-sm text-gray-500 hover:text-gray-800 py-2"
      >
        Не сейчас
      </button>
    </div>
  </div>
)}



{/* === Модалка: Преимущества MetricTree === */}
{showBenefitsModal && (
       <div
        className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-50 backdrop-blur-sm"
        onClick={() => setShowBenefitsModal(false)}
        >
        <div
        className="bg-white rounded-2xl shadow-2xl p-7 w-[650px] max-w-[92vw] max-h-[85vh] overflow-y-auto relative"
        onClick={(e) => e.stopPropagation()}
        >

      <div className="flex items-center gap-3 mb-4">
      <img
      src="/metrictree-logo.png"
      alt="MetricTree"
      className="w-32 sm:w-40 h-auto object-contain shrink-0"
      />
      <h3 className="text-xl font-semibold text-gray-900">
      Почему MetricTree полезен
      </h3>
      </div>

      <div className="space-y-3 text-gray-800 leading-relaxed">
      <div className="p-4 rounded-xl border border-gray-200 bg-gray-50">
          <div className="font-semibold mb-1">1) Быстро наводит порядок в метриках</div>
          <div className="text-sm text-gray-700">
            Генерирует структуру метрик от Business → Product → Proxy/Counter/Ops, чтобы команда говорила на одном языке.
          </div>
        </div>

        <div className="p-4 rounded-xl border border-gray-200 bg-gray-50">
        <div className="font-semibold mb-1">
          2) Находите точки роста в метриках
        </div>

       <div className="text-sm text-gray-700 space-y-2">
        <p>
        Можно кликнуть на любую метрику и получить разбор,
        который покажет, как её реально улучшить.
        </p>

        <ul className="list-disc pl-5 space-y-1">
        <li>что именно измеряет метрика</li>
        <li>почему она важна для продукта</li>
        <li>как она связана с другими метриками</li>
        <li>какие действия могут её улучшить</li>
        <li>какие есть риски и контр-метрики</li>
        </ul>

        <p className="text-gray-600">
        Выбери метрику в дереве → нажми <b>“Как улучшить эту метрику?”</b>.
        </p>
        </div>
        </div>


        <div className="p-4 rounded-xl border border-gray-200 bg-gray-50">
          <div className="font-semibold mb-1">3) Ускоряет работу: добавление, редактирование, подсказки</div>
          <div className="text-sm text-gray-700">
            Подсказки метрик + быстрые правки в дереве экономят время на фасилитации, документации и согласованиях.
          </div>
        </div>

        <div className="p-4 rounded-xl border border-gray-200 bg-gray-50">
        <div className="font-semibold mb-1">
         4) Помогает сфокусироваться, а не утонуть в метриках
         </div>
        <div className="text-sm text-gray-700">
        AI-приоритизация выделяет ключевые метрики для текущей стадии продукта
        (MVP, Growth, Scale), показывает, на чём стоит сфокусироваться в ближайшие
        2–4 недели, и какие метрики пока не стоит трогать.
        </div>
        </div>

        <div className="p-4 rounded-xl border border-gray-200 bg-gray-50">
        <div className="font-semibold mb-1">
         5) Выгрузка дерева метрик в SVG
         </div>
        <div className="text-sm text-gray-700">
        Десктоп версия позволяет выгружать дерево в векторном формате для дальнейшей работы в других приложениях.
        </div>
        </div>

        <div className="p-4 rounded-xl border border-gray-200 bg-gray-50">
        <div className="font-semibold mb-1">
         6) Автоматическая генерация A/B-экспериментов по метрикам
         </div>
        <div className="text-sm text-gray-700">
        MetricTree умеет превращать любую метрику в конкретный A/B-тест.
        </div>
        </div>

         <div className="p-4 rounded-xl border border-gray-200 bg-gray-50">
        <div className="font-semibold mb-1">
         7) Выгрузка в MIRO
         </div>
        <div className="text-sm text-gray-700">
        MetricTree позволяет автоматически выгрузить дерево в MIRO.
        </div>
        </div>


      </div>

      <div className="flex justify-end mt-6">
        <button
          onClick={() => setShowBenefitsModal(false)}
          className="px-5 py-2 bg-[#ffdd2d] text-black rounded-lg hover:brightness-95 transition font-medium"
        >
          Понятно
        </button>
      </div>
    </div>
  </div>
)}
  
{/* === Модалка: Уточняющие вопросы === */}
{showQuestionsModal && (
  <div className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-50 backdrop-blur-sm">
    <div className="bg-white rounded-2xl shadow-2xl p-7 w-[720px] max-w-[92vw] max-h-[85vh] overflow-y-auto relative">
      <h3 className="text-xl font-semibold mb-2 text-gray-900">
        Уточним продукт (1 минута)
      </h3>
      <p className="text-sm text-gray-600 mb-4">
        Чтобы дерево метрик было точнее, ответьте на несколько вопросов.
      </p>

      {questionsError ? (
        <div className="p-3 mb-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm">
          {questionsError}
        </div>
      ) : null}

      <div className="space-y-4">
        {questionsList.map((q) => (
          <div key={q.id || q.field} className="p-4 rounded-xl border border-gray-200 bg-gray-50">
            <div className="text-sm font-medium text-gray-900 mb-2">
              {q.question}
            </div>
            <input
              value={answers[q.field] || ""}
              onChange={(e) => setAnswer(q.field, e.target.value)}
              placeholder="Ваш ответ..."
              className="w-full border border-gray-300 rounded-lg p-2 bg-white focus:ring-2 focus:ring-[#ffdd2d] outline-none"
            />
            <div className="text-xs text-gray-500 mt-1">
              Поле: <span className="font-mono">{q.field}</span>
            </div>
          </div>
        ))}
      </div>

      <div className="flex gap-2 justify-end mt-5">
        {/*<button
          onClick={() => setShowQuestionsModal(false)}
          className="px-4 py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700"
        >
          Пропустить
        </button>*/}

        <button
        onClick={handleCancelGeneration}
        disabled={loading}
        className="px-4 py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700"
        >
        Отмена
        </button>  

        <button
          onClick={handleConfirmQuestions}
          disabled={loading}
          className="px-4 py-2 rounded-lg bg-[#ffdd2d] text-black hover:brightness-95 font-medium disabled:opacity-50"
        >
          {loading ? "Генерирую..." : "Продолжить"}
        </button>
      </div>
    </div>
  </div>
)}

      {/* === Модалка: Редактировать === */}
      {showEditModal && (
        <div className="fixed inset-0 bg-black bg-opacity-30 flex items-center justify-center z-[10001]">
          <div className="bg-white rounded-xl shadow-xl p-6 w-[400px] transition-all">
            <h3 className="text-lg font-semibold mb-4">Редактировать метрику</h3>

            <label className="block text-sm text-gray-700 mb-1">Название</label>
            <input
              type="text"
              value={editMetricName}
              onChange={(e) => setEditMetricName(e.target.value)}
              className="w-full border border-gray-300 rounded-lg p-2 mb-3 focus:ring-2 focus:ring-[#ffdd2d] outline-none"
            />

            <label className="block text-sm text-gray-700 mb-1">Тип метрики</label>
            <select
              value={editMetricType}
              onChange={(e) => setEditMetricType(e.target.value)}
              className="w-full border border-gray-300 rounded-lg p-2 mb-5 focus:ring-2 focus:ring-[#ffdd2d] outline-none"
            >
              <option value="business">Business</option>
              <option value="product">Product</option>
              <option value="proxy">Proxy</option>
              <option value="counter">Counter</option>
              <option value="ops">Ops</option>
            </select>

            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowEditModal(false)}
                className="px-4 py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700"
              >
                Отмена
              </button>
              <button
                onClick={handleConfirmEditMetric}
                className="px-4 py-2 rounded-lg bg-[#ffdd2d] text-black hover:brightness-95 font-medium"
              >
                Сохранить
              </button>
            </div>
          </div>
        </div>
      )}


      {showExperimentModal && (
  <div className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-[10001]">
    <div className="bg-white rounded-2xl shadow-2xl p-8 w-[700px] max-h-[85vh] overflow-y-auto">

      <h3 className="text-xl font-semibold mb-4">
        🧪 Эксперимент по метрике
      </h3>

      {experimentLoading ? (
        <p>Генерирую эксперимент…</p>
        ) : experiment ? (
  experiment.error ? (
    <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm">
      <div className="font-semibold mb-2">Ошибка</div>
      <div>{experiment.error}</div>

      {experiment.raw ? (
        <pre className="mt-3 text-xs whitespace-pre-wrap text-gray-800">
          {typeof experiment.raw === "string"
            ? experiment.raw.slice(0, 4000)
            : JSON.stringify(experiment.raw, null, 2).slice(0, 4000)}
        </pre>
      ) : null}
    </div>
  ) : (
    <div className="space-y-3 text-sm text-gray-800">
      <div><b>Гипотеза:</b> {experiment.hypothesis || "—"}</div>
      <div><b>Изменение (Variant):</b> {experiment.variant || "—"}</div>

      <div>
        <b>Метрики успеха:</b>
        {experiment.successMetrics?.length ? (
          <ul className="list-disc pl-5">
            {experiment.successMetrics.map((m, i) => <li key={i}>{m}</li>)}
          </ul>
        ) : (
          <div>—</div>
        )}
      </div>

      <div>
        <b>Guardrails:</b>
        {experiment.guardrails?.length ? (
          <ul className="list-disc pl-5">
            {experiment.guardrails.map((m, i) => <li key={i}>{m}</li>)}
          </ul>
        ) : (
          <div>—</div>
        )}
      </div>

      <div><b>Сегмент:</b> {experiment.segment || "—"}</div>
      <div><b>Длительность:</b> {experiment.duration || "—"}</div>
      <div><b>Риски:</b> {experiment.risks || "—"}</div>
    </div>
  )
) : null}


      <div className="flex justify-between items-center flex-wrap gap-3 mt-6">
  <button
    disabled={experimentLoading || !selectedMetric}
    onClick={() => {
      const cost = CREDIT_COSTS.experiment[model];

      if (
        window.confirm(
          `Сгенерировать эксперимент заново за ${cost} AI-кредит(ов)?`
        )
      ) {
        handleGenerateExperiment(selectedMetric, true);
      }
    }}
    className="px-4 py-2 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-100 transition disabled:opacity-50 disabled:cursor-not-allowed"
  >
    🔄 Сгенерировать заново ({CREDIT_COSTS.experiment[model]} кр.)
  </button>
        <button
        onClick={() => {
        setShowExperimentModal(false);

        if (pendingFeedbackSource) {
        tryOpenFeedbackModal(pendingFeedbackSource);
        setPendingFeedbackSource(null);
        }
        }}
  className="px-5 py-2 bg-[#ffdd2d] text-black rounded-lg hover:brightness-95 transition font-medium"
>
  Закрыть
</button>
      </div>

    </div>
  </div>
)}

      {/* === Модалка: AI инсайт === */}
      {showInsightModal && (
  <div className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-[10001] backdrop-blur-sm">
    <div className="bg-white rounded-2xl shadow-2xl p-8 w-[700px] max-h-[85vh] overflow-y-auto animate-fadeIn relative">

      <h3 className="text-xl font-semibold mb-4 text-gray-900 flex items-center gap-2">
        Как улучшить эту метрику
      </h3>

      {insightPending ? (
        <div className="flex items-center gap-3 text-gray-700 text-base">
          <div className="animate-spin rounded-full h-5 w-5 border-2 border-gray-300 border-t-transparent"></div>
          Анализирую метрику и ищу точки роста……
        </div>
      ) : (
        <p className="text-gray-800 whitespace-pre-wrap leading-relaxed text-base">
          {modalInsight || "Инсайт не найден."}
        </p>
      )}

      <div className="flex justify-between items-center flex-wrap gap-3 mt-6">
        <button
        disabled={insightLoading || insightPending || !selectedMetric}
        onClick={() => {
        const cost = CREDIT_COSTS.insight[model];

        if (
        window.confirm(
          `Сгенерировать рекомендации заново за ${cost} AI-кредит(ов)?`
        )
        ) {
        handleGetInsight(selectedMetric, true);
        }
        }}
        className="px-4 py-2 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-100 transition disabled:opacity-50 disabled:cursor-not-allowed"
        >
        🔄 Сгенерировать заново ({CREDIT_COSTS.insight[model]} кр.)
        </button>
        <button
        onClick={() => {
        setShowInsightModal(false);

        if (pendingFeedbackSource) {
        tryOpenFeedbackModal(pendingFeedbackSource);
        setPendingFeedbackSource(null);
        }
        }}
          className="px-5 py-2 bg-[#ffdd2d] text-black rounded-lg hover:brightness-95 transition font-medium"
        >
          Закрыть
        </button>
      </div>
    </div>
   </div>
)}

{/* === Оверлей: Генерация AI-инсайта === */}
{insightLoading && !isMobile && (
  <div className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-[9999] backdrop-blur-sm">
    <div className="bg-white rounded-2xl shadow-2xl p-6 w-[320px] max-w-[90vw] flex flex-col items-center gap-3">
      <div className="animate-spin rounded-full h-6 w-6 border-2 border-gray-300 border-t-transparent" />
      <p className="text-gray-900 font-medium text-base">
        Анализирую метрику и ищу точки роста…
      </p>
      <p className="text-xs text-gray-500 text-center">
        Анализирую выбранную метрику, связи и возможные рычаги роста
      </p>
    </div>
  </div>
)}

{/* === Модалка: Генерация дерева === */}
{loading && (
  <div className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-[9999] backdrop-blur-sm">
    <div className="bg-white rounded-2xl shadow-2xl p-6 w-[320px] max-w-[90vw] flex flex-col items-center gap-3">
      <div className="animate-spin rounded-full h-6 w-6 border-2 border-gray-300 border-t-transparent" />
      <p className="text-gray-900 font-medium text-base">
        Генерация дерева… (Может занять до 2х минут)
      </p>
      <p className="text-xs text-gray-500 text-center">
        Подбираю структуру метрик под ваш продукт
      </p>
    </div>
  </div>
)}

{/* === Оверлей: Экспорт в Miro === */}
{miroExporting && (
  <div className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-[9999] backdrop-blur-sm">
    <div className="bg-white rounded-2xl shadow-2xl p-6 w-[360px] max-w-[92vw] flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <div className="animate-spin rounded-full h-6 w-6 border-2 border-gray-300 border-t-transparent" />
        <div>
          <p className="text-gray-900 font-medium text-base">
            Выгружаю в Miro…
          </p>
          <p className="text-xs text-gray-500">
            {miroExportStatus || "Пожалуйста, подождите"}
          </p>
        </div>
      </div>

      {/* Progress bar */}
      <div className="w-full bg-gray-100 rounded-full h-2 overflow-hidden">
        <div
          className="h-2 bg-[#ffdd2d] rounded-full transition-all"
          style={{ width: `${Math.max(5, Math.min(100, miroExportProgress))}%` }}
        />
      </div>

      <div className="flex justify-between text-[11px] text-gray-500">
        <span>Не закрывайте вкладку</span>
        <span>{Math.round(miroExportProgress)}%</span>
      </div>
    </div>
  </div>
)}


{showCreditsModal && (
  <div
    className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/40 p-4"
    onClick={() => setShowCreditsModal(false)}
  >
    <div
      className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-2xl bg-white p-6 shadow-2xl"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
         <h3 className="text-xl font-bold text-gray-900">
          {creditsModalMode === "purchase"
          ? "MetricTree PRO"
          : "Недостаточно AI-кредитов"}
          </h3>
          <p className="mt-2 text-sm text-gray-600">
          {creditsModalMode === "purchase"
          ? "Больше возможностей для работы с деревьями метрик"
          : "Продолжайте работу с MetricTree PRO"}
          </p>
        </div>

        <button
          type="button"
          onClick={() => setShowCreditsModal(false)}
          className="shrink-0 text-gray-400 hover:text-gray-700 text-xl leading-none"
          aria-label="Закрыть"
        >
          ×
        </button>
      </div>

      <div className="mt-5 rounded-xl border-2 border-[#ffdd2d] p-5">
        <div className="text-lg font-bold text-gray-900">
          MetricTree PRO
        </div>

        <div className="mt-3 flex items-baseline gap-2">
          <span className="text-4xl font-bold text-gray-900">
            490 ₽
          </span>
          <span className="text-sm text-gray-500">
            разовая оплата
          </span>
        </div>

        <div className="mt-5 border-t border-gray-200 pt-4">
          <p className="mb-3 text-sm font-medium text-gray-800">
            Что входит в PRO:
          </p>

          <ul className="space-y-3 text-sm text-gray-700">
            <li className="flex items-start gap-2">
              <span className="text-green-600 font-bold">✓</span>
              <span>300 AI-кредитов для работы с метриками</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="text-green-600 font-bold">✓</span>
              <span>Безлимитный экспорт любых деревьев в Miro</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="text-green-600 font-bold">✓</span>
              <span>Кредиты и доступ к Miro без срока действия</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="text-green-600 font-bold">✓</span>
              <span>Без подписки и автоматических списаний</span>
            </li>
          </ul>
        </div>

        <button
          type="button"
          onClick={() => {
            setShowCreditsModal(false);
            handleBuyPro();
          }}
          className="mt-6 w-full rounded-xl bg-[#ffdd2d] px-4 py-3 font-semibold text-black hover:brightness-95 transition"
        >
          Получить PRO за 490 ₽
        </button>
      </div>

      <button
        type="button"
        onClick={() => setShowCreditsModal(false)}
        className="mt-4 w-full text-sm text-gray-500 hover:text-gray-800"
      >
        Продолжить без пополнения
      </button>
    </div>
  </div>
)}



{/* Подсказка о продолжении работы на компьютере */}
{showDesktopTip && (
  <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/40 p-4">
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="desktop-tip-title"
      className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-xl"
    >
      <div className="mb-3 text-3xl">💻</div>

      <h2
        id="desktop-tip-title"
        className="mb-3 text-xl font-semibold text-gray-900"
      >
        Проект сохранён!
      </h2>

      <p className="mb-3 text-sm leading-relaxed text-gray-600">
        Продолжите работу над деревом метрик на компьютере —
        на большом экране редактировать дерево удобнее.
      </p>

      <p className="mb-6 text-sm leading-relaxed text-gray-600">
      Откройте <strong>metrictree.ru</strong> на компьютере,
      войдите в свой аккаунт и продолжите работу над
      сохранённым деревом.
      </p>

      <button
        type="button"
        onClick={() => setShowDesktopTip(false)}
        className="w-full rounded-xl bg-blue-600 px-4 py-3 font-medium text-white hover:bg-blue-700"
      >
        Понятно
      </button>
    </div>
  </div>
)}

{showGuestSavePrompt &&
  !session?.user?.id &&
  !authModalOpen &&
  !showQuestionsModal &&
  !showFeedbackModal &&
  !showInsightModal &&
  !showExperimentModal && (
    <div className="fixed bottom-20 right-4 z-[9998] w-[calc(100%-2rem)] max-w-sm rounded-xl border border-gray-200 bg-white p-4 shadow-xl">
      <button
        type="button"
        onClick={() => {
          setShowGuestSavePrompt(false);
          setGuestSavePromptDismissed(true);
        }}
        className="absolute right-3 top-2 text-xl text-gray-400 hover:text-gray-700"
        aria-label="Закрыть"
      >
        ×
      </button>

      <div className="pr-6 text-base font-semibold text-gray-900">
        Не потеряйте своё дерево метрик
      </div>

      <p className="mt-2 text-sm text-gray-600">
        Создайте бесплатный аккаунт, чтобы сохранить дерево
        и продолжить работу позже.
      </p>

      <button
        type="button"
        onClick={() => {
          setShowGuestSavePrompt(false);
          setGuestSavePromptDismissed(true);
          setAuthModalReason("save_project");
          setAuthModalOpen(true);
        }}
        className="mt-4 w-full rounded-lg bg-[#ffdd2d] px-4 py-2.5 text-sm font-medium text-black hover:brightness-95"
      >
        Сохранить дерево бесплатно
      </button>

      <p className="mt-2 text-center text-xs text-gray-400">
        Можно продолжить без регистрации
      </p>
    </div>
  )}

<AuthModal
  open={authModalOpen}
  reason={authModalReason}
  onClose={() => {
    setAuthModalOpen(false);
    setAuthModalReason("default");
  }}
  onAuth={(user, isNewRegistration) => {
  setSession({ user });

  if (isNewRegistration && (treeData || nodes.length > 0)) {
    sessionStorage.setItem("metrictree_pending_autosave", "1");
  }

  setAuthModalOpen(false);
  setAuthModalReason("default");
}}
/>

{/* Автор (фиксированно снизу на мобильной версии) */}
    {isMobile && (
      <div className="fixed bottom-0 left-0 w-full text-center text-[11px] text-gray-500 py-2 bg-white border-t border-gray-200 z-[9999]">
      MetricTree. Создано Владимиром Павловым •{" "}
        <a
          href="https://t.me/v_v_pavloff"
          target="_blank"
          rel="noopener noreferrer"
          className="text-blue-600 hover:underline"
        >
        Telegram
      </a>
      </div>
    )}
    </div>
  );
}

