import { useState, useEffect, useRef } from "react";

const AUTH_REASONS = {
  default: "Войдите, чтобы сохранять проекты и продолжать работу.",
  generation_limit: "Вы использовали бесплатную гостевую генерацию. Зарегистрируйтесь и получите 30 AI-кредитов для дальнейшей работы.",
  export_csv: "Создайте бесплатный аккаунт, чтобы скачать дерево метрик в CSV.",
  export_txt: "Создайте бесплатный аккаунт, чтобы скачать дерево метрик в TXT.",
  export_svg: "Создайте бесплатный аккаунт, чтобы скачать дерево метрик в SVG.",
  export_miro: "Создайте бесплатный аккаунт, чтобы экспортировать дерево в Miro.",
  insight: "Создайте бесплатный аккаунт, чтобы получить AI-анализ выбранной метрики.",
  experiment: "Создайте бесплатный аккаунт, чтобы сформировать гипотезу A/B-эксперимента.",
  prioritization: "Создайте бесплатный аккаунт, чтобы приоритизировать метрики дерева.",
  suggestion: "Создайте бесплатный аккаунт, чтобы получить AI-подсказки по метрикам.",
  save_project: "Создайте бесплатный аккаунт, чтобы сохранить дерево и вернуться к нему позже.",
};

const AI_AUTH_TITLES = {
  insight: "Узнайте, как улучшить метрику",
  experiment: "Создайте эксперимент для метрики",
  suggestion: "Добавьте новую метрику",
  prioritization: "Определите приоритетные метрики",
};

export default function AuthModal({ open, onClose, onAuth, reason = "default" }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [referralCode, setReferralCode] = useState(() => {
  const params = new URLSearchParams(window.location.search);
  const code = (params.get("ref") || "").trim().toUpperCase();

  if (code) {
    sessionStorage.setItem("metrictree_referral_code", code);
    return code;
  }

  return sessionStorage.getItem("metrictree_referral_code") || "";
  });
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState(
  reason === "default" ? "login" : "register"
  );

  const [message, setMessage] = useState("");

  const [yandexLoading, setYandexLoading] = useState(false);
  const [linkYandex, setLinkYandex] = useState(false);

  const yandexCleanupRef = useRef(null);

  useEffect(() => {
  if (!open) {
    yandexCleanupRef.current?.();
    setYandexLoading(false);
    setLinkYandex(false);
  }

  return () => yandexCleanupRef.current?.();
  }, [open]);

  useEffect(() => {
  if (open) {
    setMode(reason === "default" ? "login" : "register");
    setMessage("");
  }
  }, [open, reason]);  

  const startYandexAuth = () => {
  if (yandexCleanupRef.current) return;

  const flowId = Array.from(
    crypto.getRandomValues(new Uint8Array(16)),
    (byte) => byte.toString(16).padStart(2, "0")
  ).join("");

  const params = new URLSearchParams({
    flow: flowId,
    ref: referralCode || "",
  });

  setYandexLoading(true);
  setLinkYandex(false);
  setMessage("");

  let popup;
  let channel;
  let timeout;
  let finished = false;

  const cleanup = () => {
    window.removeEventListener("message", receiveMessage);
    channel?.close();
    clearTimeout(timeout);

    try {
      popup?.close();
    } catch {}

    yandexCleanupRef.current = null;
  };

  const handleResult = async (result) => {
    if (
      finished ||
      result?.type !== "metrictree-yandex-auth" ||
      result.flowId !== flowId
    ) {
      return;
    }

    finished = true;
    cleanup();

    try {
      if (result.status === "success") {
        const res = await fetch("/api/auth/me");
        const data = await res.json();

        if (!res.ok || !data.user) {
          throw new Error("Не удалось получить данные аккаунта");
        }

        if (result.isNewRegistration) {
          sessionStorage.removeItem("metrictree_referral_code");
        }

        onAuth?.(data.user, result.isNewRegistration);
        onClose();

      } else if (result.status === "link_required") {
        setEmail(result.email);
        setPassword("");
        setMode("login");
        setLinkYandex(true);
        setMessage("Введите пароль MetricTree для привязки Яндекс ID.");

      } else {
        setMessage(result.message || "Ошибка авторизации через Яндекс");
      }
    } catch (e) {
      setMessage(e.message);
    } finally {
      setYandexLoading(false);
    }
  };

  const receiveMessage = (event) => {
    if (
      event.origin === window.location.origin &&
      event.source === popup
    ) {
      handleResult(event.data);
    }
  };

  window.addEventListener("message", receiveMessage);

  if ("BroadcastChannel" in window) {
    channel = new BroadcastChannel("metrictree-yandex");
    channel.onmessage = (event) => handleResult(event.data);
  }

  yandexCleanupRef.current = cleanup;

  popup = window.open(
    `/api/auth/yandex/start?${params.toString()}`,
    `metrictree_yandex_${flowId}`,
    "popup=yes,width=500,height=650"
  );

  if (!popup) {
    cleanup();
    setYandexLoading(false);
    setMessage("Разрешите всплывающие окна в браузере.");
    return;
  }

  timeout = setTimeout(() => {
    finished = true;
    cleanup();
    setYandexLoading(false);
    setMessage("Время авторизации истекло. Попробуйте ещё раз.");
  }, 10 * 60 * 1000);
  };

  if (!open) return null;

  const requestPasswordReset = async () => {
  try {
    setLoading(true);
    setMessage("");

    const res = await fetch("/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });

    const data = await res.json();

    if (!res.ok) {
      throw new Error(data?.error || "Не удалось отправить письмо");
    }

    setMessage(data.message);
  } catch (e) {
    setMessage(e?.message || "Произошла ошибка. Попробуйте позже.");
  } finally {
    setLoading(false);
  }
  };



  const submit = async () => {
    try {
      setLoading(true);

      const endpoint =
        mode === "login"
          ? "/api/auth/login"
          : "/api/auth/register";

      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
        email,
        password,
        ...(mode === "login" && linkYandex
        ? { linkYandex: true }
        : {}),
        ...(mode === "register" && referralCode
        ? { referralCode }
        : {}),
      }),
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data?.error || "Ошибка авторизации");
      }

      if (mode === "register") {
      sessionStorage.removeItem("metrictree_referral_code");
      }

      onAuth?.(data.user, mode === "register");
      onClose();

    } catch (e) {
      alert(e?.message || "Ошибка авторизации");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black bg-opacity-40 flex items-center justify-center z-[9999] backdrop-blur-sm">
      <div className="bg-white rounded-2xl shadow-2xl p-6 w-[420px] max-w-[92vw] max-h-[90vh] overflow-y-auto border border-gray-200">

        <div className="flex items-start justify-between gap-4 mb-4">
          <div>
            <h3 className="text-lg font-semibold text-gray-900">
            {mode === "forgot"
            ? "Восстановление пароля"
            : mode === "login"
            ? "Вход"
            : AI_AUTH_TITLES[reason]
            ? AI_AUTH_TITLES[reason]
            : reason === "export_miro"
            ? "Экспортируйте дерево метрик в Miro"
            : reason === "default"
            ? "Регистрация"
            : reason === "generation_limit"
            ? "Продолжите работу бесплатно"
            : "Сохраните результат работы"}
            </h3>

            
            {mode === "register" && (
            <p className="text-sm text-gray-500">
            {reason === "generation_limit" ? (
            <>
            Вы использовали бесплатную гостевую генерацию.{" "}
            Зарегистрируйтесь и получите{" "}
            <strong className="font-bold text-gray-900">
            30 AI-кредитов
            </strong>{" "}
            для дальнейшей работы.
            </>
            ) : AI_AUTH_TITLES[reason] ? (
            "Создайте бесплатный аккаунт, чтобы получить AI-анализ и рекомендации."
            ) : reason === "export_miro" ? (
            "Создайте бесплатный аккаунт, чтобы сохранить дерево и перейти к экспорту в Miro."
            ) : (
            AUTH_REASONS[reason] || AUTH_REASONS.default
            )}
            </p>
            )}

            {mode === "register" && reason !== "default" && (
            <div className="mt-4 space-y-2">
        <div className="flex items-center gap-2 text-sm text-gray-700">
        <span className="text-green-600 font-semibold">✓</span>
        <span>
        {AI_AUTH_TITLES[reason] || reason === "export_miro"
        ? "30 бесплатных AI-кредитов после регистрации"
        : "Ваше дерево останется доступным"}
        </span>
        </div>

        <div className="flex items-center gap-2 text-sm text-gray-700">
        <span className="text-green-600 font-semibold">✓</span>
        <span>
        {reason === "export_miro"
        ? "Экспорт в Miro доступен с MetricTree PRO — 490 ₽"
        : AI_AUTH_TITLES[reason]
        ? "Сохраните дерево и продолжите работу позже"
        : reason === "generation_limit"
        ? "Генерируйте новые деревья и используйте AI-функции"
        : "Сможете продолжить работу позже"}
        </span>
        </div>
        </div>
            )}
          </div>

          <button
            onClick={onClose}
            className="text-gray-500 hover:text-black text-lg"
            aria-label="Закрыть"
          >
            ✕
          </button>
        </div>

        {mode !== "forgot" && (
  <>
    <button
      type="button"
      disabled={loading}
      onClick={yandexLoading
        ? () => {
            yandexCleanupRef.current?.();
            setYandexLoading(false);
            setMessage("");
          }
        : startYandexAuth}
      className="w-full flex items-center justify-center gap-3 border border-gray-300 rounded-xl py-3 mb-4 hover:bg-gray-50 transition font-medium disabled:opacity-50"
    >
      <span className="bg-[#FC3F1D] text-white rounded-full w-6 h-6 flex items-center justify-center font-bold">
        Я
      </span>

      {yandexLoading
        ? "Отменить авторизацию"
        : "Войти с Яндекс ID"}
    </button>

    <div className="flex items-center gap-3 mb-4">
      <div className="flex-1 border-t border-gray-200" />
      <span className="text-sm text-gray-400">или</span>
      <div className="flex-1 border-t border-gray-200" />
    </div>

    {message && (
      <p className="text-sm text-gray-700 mb-3">
        {message}
      </p>
    )}
  </>
)}

        <label className="block text-sm text-gray-700 mb-1">
          Email
        </label>

        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@company.com"
          className="w-full border border-gray-300 rounded-xl p-2 mb-3 focus:ring-2 focus:ring-[#ffdd2d] outline-none"
        />


        {mode !== "forgot" && (
        <>

        <label className="block text-sm text-gray-700 mb-1">
          Пароль
        </label>

        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Минимум 8 символов"
          className="w-full border border-gray-300 rounded-xl p-2 mb-4 focus:ring-2 focus:ring-[#ffdd2d] outline-none"
        />

        {mode === "register" && password.length > 0 && password.length < 8 && (
        <p className="text-sm text-red-600 -mt-3 mb-3">
        Пароль должен содержать минимум 8 символов
        </p>
        )}  
        {mode === "register" && (
        <div className="mb-4">
        <label className="block text-sm text-gray-700 mb-1">
        Реферальный код (необязательно)
        </label>

        <input
        type="text"
        value={referralCode}
        onChange={(e) =>
        setReferralCode(e.target.value.trim().toUpperCase())
        }
        placeholder="MT-XXXXXXXXXXXX"
        maxLength={19}
        className="w-full border border-gray-300 rounded-xl p-2 focus:ring-2 focus:ring-[#ffdd2d] outline-none"
        />

        {referralCode && (
        <p className="text-sm text-green-700 mt-2">
        По приглашению вы получите 80 AI-кредитов вместо 30
        </p>
        )}
        </div>
        )}
          </>
        )}


        <button
          onClick={mode === "forgot" ? requestPasswordReset : submit}
          disabled={!email || (mode === "register" && password.length < 8) || loading || yandexLoading}
          className="w-full bg-[#ffdd2d] text-black rounded-xl px-4 py-2 hover:brightness-95 disabled:opacity-50 transition font-medium"
        >
        {loading
        ? "Подождите…"
        : mode === "forgot"
        ? "Отправить ссылку"
        : mode === "login"
        ? "Войти"
        : "Регистрация"}
        </button>

        {mode === "login" && (
         <div className="mt-3 text-center">
        <button
        type="button"
        onClick={() => {
        setMessage("");
        setMode("forgot");
        }}
        className="text-sm text-gray-600 underline hover:text-black"
        >
        Забыли пароль?
        </button>
        </div>
        )}


        {mode === "forgot" && (
        <div className="mt-3 text-center">
        {message && (
        <p className="mb-3 text-sm text-gray-700">{message}</p>
        )}
        <button
        type="button"
        onClick={() => {
        setMessage("");
        setMode("login");
        }}
        className="text-sm text-gray-600 underline hover:text-black"
        >
        Вернуться ко входу
        </button>
        </div>
        )}
        {mode !== "forgot" && (
        <div className="mt-4 text-center text-sm text-gray-500">
          {mode === "login" ? "Нет аккаунта?" : "Уже есть аккаунт?"}{" "}
          <button
            onClick={() =>
              setMode(mode === "login" ? "register" : "login")
            }
            className="text-black font-medium underline"
          >
            {mode === "login" ? "Зарегистрироваться" : "Войти"}
          </button>
        </div>
        )}

      </div>
    </div>
  );
}