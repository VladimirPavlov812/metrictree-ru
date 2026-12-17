import express from "express";
import pg from "pg";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import cookieParser from "cookie-parser";
import crypto from "node:crypto";
import nodemailer from "nodemailer";
const MIRO_EXPORT_FREE = process.env.MIRO_EXPORT_FREE === "true";

const USE_MIRO_PROXY = process.env.USE_MIRO_PROXY === "true";
const MIRO_PROXY_URL = process.env.MIRO_PROXY_URL || "https://miro-connect.metrictree.ru";
const MIRO_PROXY_SECRET = process.env.MIRO_PROXY_SECRET;

const { Pool } = pg;

const app = express();

const mailTransport = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 465),
  secure: process.env.SMTP_SECURE === "true",
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASSWORD,
  },
});

app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());

const pool = new Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
});

const COOKIE_NAME = "metrictree_session";
const ROBOKASSA_MERCHANT_LOGIN = process.env.ROBOKASSA_MERCHANT_LOGIN;
const ROBOKASSA_TEST_MODE = process.env.ROBOKASSA_TEST_MODE === "true";

const ROBOKASSA_PASSWORD_1 = ROBOKASSA_TEST_MODE
  ? process.env.ROBOKASSA_TEST_PASSWORD_1
  : process.env.ROBOKASSA_PROD_PASSWORD_1;

const ROBOKASSA_PASSWORD_2 = ROBOKASSA_TEST_MODE
  ? process.env.ROBOKASSA_TEST_PASSWORD_2
  : process.env.ROBOKASSA_PROD_PASSWORD_2;


function hashResetToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function generateReferralCode() {
  return "MT-" + crypto.randomBytes(8).toString("hex").toUpperCase();
}

function createToken(user) {
  return jwt.sign(
    {
      userId: user.id,
      email: user.email,
    },
    process.env.JWT_SECRET,
    { expiresIn: "30d" }
  );
}

function setSessionCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 30 * 24 * 60 * 60 * 1000,
    path: "/",
  });
}

function authRequired(req, res, next) {
  const token = req.cookies[COOKIE_NAME];

  if (!token) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Invalid session" });
  }
}

// -----------------------
// YANDEX ID OAUTH
// -----------------------

const YANDEX_STATE_COOKIE = "metrictree_yandex_state";

function yandexOAuthKey() {
  return crypto
    .createHmac("sha256", process.env.JWT_SECRET)
    .update("metrictree-yandex-oauth")
    .digest();
}

function yandexCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api/auth/yandex",
  };
}

app.get("/api/auth/yandex/start", (req, res) => {
  const clientId = process.env.YANDEX_OAUTH_CLIENT_ID;
  const clientSecret = process.env.YANDEX_OAUTH_CLIENT_SECRET;
  const redirectUri = process.env.YANDEX_OAUTH_REDIRECT_URI;

  if (!clientId || !clientSecret || !redirectUri) {
    return res.status(503).send("Yandex ID is not configured");
  }

  const flowId = String(req.query.flow || "");

  if (!/^[a-f0-9]{32}$/.test(flowId)) {
    return res.status(400).send("Invalid OAuth flow");
  }

  const state = crypto.randomBytes(32).toString("hex");
  const verifier = crypto.randomBytes(32).toString("base64url");

  const challenge = crypto
    .createHash("sha256")
    .update(verifier)
    .digest("base64url");

  const referralCode = String(req.query.ref || "")
    .trim()
    .toUpperCase()
    .slice(0, 19);

  const stateToken = jwt.sign(
    { state, verifier, flowId, referralCode },
    yandexOAuthKey(),
    {
      expiresIn: "10m",
      audience: "metrictree-yandex-state",
    }
  );

  res.cookie(YANDEX_STATE_COOKIE, stateToken, {
    ...yandexCookieOptions(),
    maxAge: 10 * 60 * 1000,
  });

  const url = new URL("https://oauth.yandex.ru/authorize");

  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();

  res.redirect(url.toString());
});

const YANDEX_LINK_COOKIE = "metrictree_yandex_link";

function yandexLinkCookieOptions() {
  return {
    ...yandexCookieOptions(),
    path: "/api/auth/login",
  };
}

function sendYandexResult(res, flowId, result) {
  const origin = new URL(
    process.env.YANDEX_OAUTH_REDIRECT_URI
  ).origin;

  const message = JSON.stringify({
    type: "metrictree-yandex-auth",
    flowId,
    ...result,
  }).replace(/</g, "\\u003c");

  const nonce = crypto.randomBytes(16).toString("base64");

  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  res.set(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`
  );

  return res.type("html").send(`
    <!DOCTYPE html>
    <html lang="ru">
      <meta charset="UTF-8">
      <title>MetricTree</title>
      <body>
        <p>Авторизация завершена. Можно закрыть окно.</p>
        <script nonce="${nonce}">
          const message = ${message};

          try {
            window.opener?.postMessage(
              message,
              ${JSON.stringify(origin)}
            );
          } catch {}

          try {
            const channel = new BroadcastChannel("metrictree-yandex");
            channel.postMessage(message);
            channel.close();
          } catch {}

          setTimeout(() => window.close(), 500);
        </script>
      </body>
    </html>
  `);
}

app.get("/api/auth/yandex/callback", async (req, res) => {
  let oauth;
  let client;

  try {
    oauth = jwt.verify(
      req.cookies[YANDEX_STATE_COOKIE],
      yandexOAuthKey(),
      {
        audience: "metrictree-yandex-state",
        algorithms: ["HS256"],
      }
    );
  } catch {
    return res.status(400).send("OAuth session expired");
  }

  res.clearCookie(
    YANDEX_STATE_COOKIE,
    yandexCookieOptions()
  );

  if (req.query.state !== oauth.state) {
    return res.status(400).send("Invalid OAuth state");
  }

  if (req.query.error || typeof req.query.code !== "string") {
    return sendYandexResult(res, oauth.flowId, {
      status: "error",
      message: "Авторизация через Яндекс отменена",
    });
  }

  try {
    const tokenRes = await fetch(
      "https://oauth.yandex.ru/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: req.query.code,
          client_id: process.env.YANDEX_OAUTH_CLIENT_ID,
          client_secret: process.env.YANDEX_OAUTH_CLIENT_SECRET,
          code_verifier: oauth.verifier,
        }),
        signal: AbortSignal.timeout(15000),
      }
    );

    if (!tokenRes.ok) {
      throw new Error("Yandex token exchange failed");
    }

    const tokenData = await tokenRes.json();

    const infoRes = await fetch(
      "https://login.yandex.ru/info?format=json",
      {
        headers: {
          Authorization: `OAuth ${tokenData.access_token}`,
        },
        signal: AbortSignal.timeout(15000),
      }
    );

    if (!infoRes.ok) {
      throw new Error("Yandex user information failed");
    }

    const info = await infoRes.json();
    const yandexId = String(info.id || "");
    const email = normalizeEmail(info.default_email);

    if (
      !yandexId ||
      !email ||
      !email.includes("@") ||
      info.client_id !== process.env.YANDEX_OAUTH_CLIENT_ID
    ) {
      throw new Error("Invalid Yandex account");
    }

    client = await pool.connect();
    await client.query("BEGIN");

    const existing = await client.query(
      `SELECT id, email, created_at
       FROM users
       WHERE yandex_id = $1
       FOR UPDATE`,
      [yandexId]
    );

    let user = existing.rows[0];
    let isNewRegistration = false;

    if (!user) {
      const byEmail = await client.query(
        `SELECT id, email, yandex_id
         FROM users
         WHERE email = $1
         FOR UPDATE`,
        [email]
      );

      if (byEmail.rows.length) {
        const account = byEmail.rows[0];

        await client.query("COMMIT");

        if (account.yandex_id) {
          return sendYandexResult(res, oauth.flowId, {
            status: "error",
            message: "Email уже связан с другим аккаунтом Яндекса",
          });
        }

        const linkToken = jwt.sign(
          { email, yandexId },
          yandexOAuthKey(),
          {
            expiresIn: "10m",
            audience: "metrictree-yandex-link",
          }
        );

        res.cookie(YANDEX_LINK_COOKIE, linkToken, {
          ...yandexLinkCookieOptions(),
          maxAge: 10 * 60 * 1000,
        });

        return sendYandexResult(res, oauth.flowId, {
          status: "link_required",
          email,
          message: "Подтвердите пароль существующего аккаунта",
        });
      }

      let referrerId = null;

      if (oauth.referralCode) {
        const referrer = await client.query(
          "SELECT id FROM users WHERE referral_code = $1",
          [oauth.referralCode]
        );

        if (!referrer.rows.length) {
          throw new Error("Referral code not found");
        }

        referrerId = referrer.rows[0].id;
      }

      const created = await client.query(
        `INSERT INTO users
           (email, yandex_id, password_hash, referral_code)
         VALUES ($1, $2, NULL, $3)
         RETURNING id, email, created_at`,
        [email, yandexId, generateReferralCode()]
      );

      user = created.rows[0];

      await client.query(
        `INSERT INTO credit_balances
           (user_id, free_credits, paid_credits)
         VALUES ($1, $2, 0)`,
        [user.id, referrerId ? 80 : 30]
      );

      if (referrerId) {
        await client.query(
          `INSERT INTO referrals
             (referrer_id, referred_id, activated_at)
           VALUES ($1, $2, NOW())`,
          [referrerId, user.id]
        );

        const bonus = await client.query(
          `UPDATE credit_balances
           SET free_credits = free_credits + 100,
               updated_at = NOW()
           WHERE user_id = $1`,
          [referrerId]
        );

        if (bonus.rowCount !== 1) {
          throw new Error("Failed to award referral bonus");
        }
      }

      isNewRegistration = true;
    }

    await client.query("COMMIT");

    setSessionCookie(res, createToken(user));

    return sendYandexResult(res, oauth.flowId, {
      status: "success",
      isNewRegistration,
    });

  } catch (err) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
    }

    console.error("Yandex OAuth error:", err.message);

    return sendYandexResult(res, oauth.flowId, {
      status: "error",
      message: "Не удалось войти через Яндекс. Попробуйте ещё раз.",
    });

  } finally {
    client?.release();
  }
});


// -----------------------
// AUTH: REGISTER
// -----------------------


app.post("/api/auth/register", async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || "");
  const invitedByCode = String(req.body?.referralCode || "")
    .trim()
    .toUpperCase();

  if (!email || !email.includes("@")) {
    return res.status(400).json({ error: "Введите корректный email" });
  }

  if (password.length < 8) {
    return res.status(400).json({
      error: "Пароль должен содержать минимум 8 символов",
    });
  }

  if (invitedByCode && !/^MT-[A-F0-9]{12,16}$/.test(invitedByCode)) {
    return res.status(400).json({
      error: "Некорректный реферальный код",
    });
  }

  let client;

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    client = await pool.connect();
    await client.query("BEGIN");

    let referrerId = null;

    if (invitedByCode) {
      const referrerResult = await client.query(
        `SELECT id FROM users WHERE referral_code = $1 LIMIT 1`,
        [invitedByCode]
      );

      if (!referrerResult.rows.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "Реферальный код не найден",
        });
      }

      referrerId = referrerResult.rows[0].id;
    }

    const referralCode = generateReferralCode();

    const result = await client.query(
      `INSERT INTO users (email, password_hash, referral_code)
       VALUES ($1, $2, $3)
       RETURNING id, email, created_at, referral_code`,
      [email, passwordHash, referralCode]
    );

    const user = result.rows[0];

    await client.query(
      `INSERT INTO credit_balances
         (user_id, free_credits, paid_credits)
       VALUES ($1, $2, 0)`,
      [user.id, referrerId ? 80 : 30]
    );

    if (referrerId) {
    await client.query(
    `INSERT INTO referrals (referrer_id, referred_id, activated_at)
     VALUES ($1, $2, NOW())`,
    [referrerId, user.id]
    );

    const bonusResult = await client.query(
    `UPDATE credit_balances
     SET free_credits = free_credits + 100,
         updated_at = NOW()
     WHERE user_id = $1
     RETURNING free_credits`,
    [referrerId]
    );

    if (bonusResult.rowCount !== 1) {
    throw new Error("Failed to award referral bonus");
    }
    }

    await client.query("COMMIT");

    const token = createToken(user);
    setSessionCookie(res, token);

    return res.status(201).json({ user });
  } catch (err) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
    }

    if (err?.code === "23505") {
      if (err.constraint === "users_email_key") {
        return res.status(409).json({
          error: "Пользователь с таким email уже существует",
        });
      }

      return res.status(409).json({
        error: "Конфликт уникального кода. Попробуйте ещё раз.",
      });
    }

    console.error("Register error:", err);
    return res.status(500).json({
      error: "Internal server error",
    });
  } finally {
    client?.release();
  }
});



// -----------------------
// AUTH: FORGOT PASSWORD
// -----------------------

app.post("/api/auth/forgot-password", async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const genericResponse = {
    message: "Если такой email зарегистрирован, мы отправим ссылку для восстановления пароля.",
  };

  if (!email || email.length > 254) {
    return res.status(400).json({ error: "Укажите корректный email" });
  }

  try {
    const { rows } = await pool.query(
      "SELECT id, email FROM users WHERE email = $1 LIMIT 1",
      [email]
    );

    if (rows.length === 0) {
      return res.json(genericResponse);
    }

    const user = rows[0];
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashResetToken(token);
    const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);

    await pool.query(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [user.id, tokenHash, expiresAt]
    );

    const resetUrl = new URL("/reset-password", "https://metrictree.ru");
    resetUrl.searchParams.set("token", token);

    await mailTransport.sendMail({
      from: process.env.MAIL_FROM,
      to: user.email,
      subject: "Восстановление пароля MetricTree",
      text: `Для установки нового пароля перейдите по ссылке:\n\n${resetUrl.toString()}\n\nСсылка действует 30 минут. Если вы не запрашивали восстановление пароля, проигнорируйте это письмо.`,
    });

    return res.json(genericResponse);
  } catch (err) {
    console.error("Forgot password error:", err);
    return res.status(500).json({ error: "Не удалось обработать запрос. Попробуйте позже." });
  }
});


// -----------------------
// AUTH: RESET PASSWORD
// -----------------------

app.post("/api/auth/reset-password", async (req, res) => {
  const token = String(req.body?.token || "");
  const password = req.body?.password;

  if (!/^[a-f0-9]{64}$/.test(token)) {
    return res.status(400).json({ error: "Недействительная ссылка восстановления" });
  }

  if (typeof password !== "string" || password.length < 8 || password.length > 72) {
    return res.status(400).json({ error: "Пароль должен содержать от 8 до 72 символов" });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `UPDATE password_reset_tokens
       SET used_at = NOW()
       WHERE token_hash = $1
         AND used_at IS NULL
         AND expires_at > NOW()
       RETURNING user_id`,
      [hashResetToken(token)]
    );

    if (rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "Ссылка недействительна или срок её действия истёк",
      });
    }

    const passwordHash = await bcrypt.hash(password, 12);

    await client.query(
      "UPDATE users SET password_hash = $1 WHERE id = $2",
      [passwordHash, rows[0].user_id]
    );

    await client.query(
      `UPDATE password_reset_tokens
       SET used_at = NOW()
       WHERE user_id = $1 AND used_at IS NULL`,
      [rows[0].user_id]
    );

    await client.query("COMMIT");
    res.clearCookie(COOKIE_NAME, { path: "/" });

    return res.json({ message: "Пароль успешно изменён. Войдите с новым паролем." });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Reset password error:", err);
    return res.status(500).json({ error: "Не удалось изменить пароль. Попробуйте позже." });
  } finally {
    client.release();
  }
});


// -----------------------
// AUTH: LOGIN
// -----------------------

app.post("/api/auth/login", async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || "");

    const result = await pool.query(
      `
      SELECT id, email, password_hash, created_at
      FROM users
      WHERE email = $1
      LIMIT 1
      `,
      [email]
    );

    const user = result.rows[0];

    if (!user?.password_hash) {
      return res.status(401).json({
        error: "Неверный email или пароль",
      });
    }

    const ok = await bcrypt.compare(password, user.password_hash);

    if (!ok) {
      return res.status(401).json({
        error: "Неверный email или пароль",
      });
    }


    if (req.body?.linkYandex === true) {
  let link;

  try {
    link = jwt.verify(
      req.cookies[YANDEX_LINK_COOKIE],
      yandexOAuthKey(),
      {
        audience: "metrictree-yandex-link",
        algorithms: ["HS256"],
      }
    );
  } catch {
    return res.status(401).json({
      error: "Срок привязки Яндекс ID истёк. Повторите авторизацию.",
    });
  }

  if (link.email !== email || !link.yandexId) {
    return res.status(400).json({
      error: "Email аккаунта не совпадает",
    });
  }

  try {
    const linked = await pool.query(
      `UPDATE users
       SET yandex_id = $1
       WHERE id = $2
         AND email = $3
         AND (yandex_id IS NULL OR yandex_id = $1)
       RETURNING id`,
      [link.yandexId, user.id, email]
    );

    if (linked.rowCount !== 1) {
      return res.status(409).json({
        error: "Не удалось привязать Яндекс ID",
      });
    }
  } catch (err) {
    if (err.code === "23505") {
      return res.status(409).json({
        error: "Яндекс ID уже привязан к другому аккаунту",
      });
    }

    throw err;
  }
}

res.clearCookie(
  YANDEX_LINK_COOKIE,
  yandexLinkCookieOptions()
);

    const token = createToken(user);
    setSessionCookie(res, token);

    return res.json({
      user: {
        id: user.id,
        email: user.email,
        created_at: user.created_at,
      },
    });
  } catch (err) {
    console.error("Login error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// -----------------------
// AUTH: LOGOUT
// -----------------------

app.post("/api/auth/logout", (req, res) => {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
  });

  return res.json({ ok: true });
});

// -----------------------
// AUTH: CURRENT USER
// -----------------------

app.get("/api/auth/me", authRequired, async (req, res) => {
  try {
    const result = await pool.query(
      `
      SELECT id, email, created_at, plan, pro_until
      FROM users
      WHERE id = $1
      LIMIT 1
      `,
      [req.user.userId]
    );

    const user = result.rows[0];

    if (!user) {
      return res.status(401).json({ error: "User not found" });
    }

    return res.json({ user });
  } catch (err) {
    console.error("Auth me error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});


app.get("/api/referrals/me", authRequired, async (req, res) => {
  try {
    const userId = req.user.userId;

    const result = await pool.query(
      `SELECT
         u.referral_code,
         COUNT(r.id)::int AS invited_count,
         COUNT(r.activated_at)::int AS activated_count
       FROM users u
       LEFT JOIN referrals r ON r.referrer_id = u.id
       WHERE u.id = $1
       GROUP BY u.id, u.referral_code`,
      [userId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "User not found" });
    }

    const row = result.rows[0];

    return res.json({
      referralCode: row.referral_code,
      referralLink:
        `https://metrictree.ru/?ref=${encodeURIComponent(row.referral_code)}`,
      invitedCount: row.invited_count,
      activatedCount: row.activated_count,
      earnedCredits: row.activated_count * 100,
    });
  } catch (err) {
    console.error("Referral stats error:", err);
    return res.status(500).json({
      error: "Internal server error",
    });
  }
});

// -----------------------
// QUOTAS
// -----------------------

const PRO_PRICE_RUB = 490;

const PAID_PACKAGE_CREDITS = 300;

app.get("/api/quota", authRequired, async (req, res) => {
  try {
    const userId = req.user.userId;

    const result = await pool.query(
      `
      SELECT free_credits, paid_credits
      FROM credit_balances
      WHERE user_id = $1
      `,
      [userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: "Credit balance not found",
      });
    }

    const { free_credits, paid_credits } = result.rows[0];

    return res.json({
      credits: {
        freeCredits: free_credits,
        paidCredits: paid_credits,
        left: free_credits + paid_credits,
      },
    });
  } catch (err) {
    console.error("Credits get error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

async function createGenerateOperation(userId) {
  const result = await pool.query(
    `
    INSERT INTO ai_operations (
      user_id,
      operation,
      calls_used,
      max_calls,
      expires_at
    )
    VALUES ($1, 'generate', 0, 3, now() + interval '30 minutes')
    RETURNING id, operation, calls_used, max_calls, expires_at
    `,
    [userId]
  );

  return result.rows[0];
}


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
  metric_description: {
    "gpt-4.1": 1,
  },
};

async function consumeCredits(userId, amount) {
  const result = await pool.query(
    `
    UPDATE credit_balances
    SET
      free_credits = GREATEST(free_credits - $2, 0),
      paid_credits = paid_credits - GREATEST($2 - free_credits, 0),
      updated_at = now()
    WHERE user_id = $1
      AND (free_credits + paid_credits) >= $2
    RETURNING free_credits, paid_credits
    `,
    [userId, amount]
  );

  if (result.rows.length === 0) {
    return {
      ok: false,
      left: 0,
    };
  }

  const { free_credits, paid_credits } = result.rows[0];

  return {
    ok: true,
    left: free_credits + paid_credits,
  };
}


app.post("/api/generate/start", authRequired, async (req, res) => {
  try {
    const { model } = req.body || {};
    if (
  model === "yandexgpt-5.1" &&
  (!process.env.YANDEX_LLM_API_KEY || !process.env.YANDEX_FOLDER_ID)
) {
  return res.status(503).json({
    error: "YandexGPT is not configured",
  });
}
    const cost = CREDIT_COSTS.generate[model];

    if (!cost) {
    return res.status(400).json({
    error: "Invalid model",
    });
    }

    const quota = await consumeCredits(req.user.userId, cost);

    if (!quota.ok) {
      return res.status(429).json({
        error: "Quota exceeded",
        type: "generate",
        left: 0,
      });
    }

    const operation = await createGenerateOperation(req.user.userId);

    return res.json({
      generationId: operation.id,
      expiresAt: operation.expires_at,
      quota: {
      left: quota.left,
      },
    });
  } catch (err) {
    console.error("Generate start error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});


// -----------------------
// PAYMENTS / ROBOKASSA
// -----------------------
function robokassaMd5(value) {
  return crypto
    .createHash("md5")
    .update(value, "utf8")
    .digest("hex");
}
function safeEqualHex(a, b) {
  const left = Buffer.from(String(a || "").toLowerCase(), "utf8");
  const right = Buffer.from(String(b || "").toLowerCase(), "utf8");

  if (left.length !== right.length) {
    return false;
  }

  return crypto.timingSafeEqual(left, right);
}

app.post("/api/payments/pro", authRequired, async (req, res) => {
  try {
    if (!ROBOKASSA_MERCHANT_LOGIN || !ROBOKASSA_PASSWORD_1) {
      return res.status(503).json({ error: "Payments are not configured" });
    }

    const amount = PRO_PRICE_RUB.toFixed(2);

    const result = await pool.query(
    `
    INSERT INTO payments (
    user_id,
    amount,
    currency,
    status,
    plan,
    duration_days
    )
    VALUES ($1, $2, 'RUB', 'pending', 'operations', 0)
    RETURNING id
    `,
    [req.user.userId, amount]
    );

    const invId = result.rows[0].id;
    const receipt = {
      sno: "usn_income",
      items: [
        {
          name: "MetricTree - 300 AI credits",
          quantity: 1,
          sum: PRO_PRICE_RUB,
          payment_method: "full_prepayment",
          payment_object: "service",
          tax: "none",
        },
      ],
    };

    const receiptEncoded = encodeURIComponent(JSON.stringify(receipt));

    const signature = robokassaMd5(
      `${ROBOKASSA_MERCHANT_LOGIN}:${amount}:${invId}:${receiptEncoded}:${ROBOKASSA_PASSWORD_1}`
    );

    const paymentFields = {
      MerchantLogin: ROBOKASSA_MERCHANT_LOGIN,
      OutSum: amount,
      InvId: String(invId),
      Description: "MetricTree - 300 AI credits",
      SignatureValue: signature,
      Culture: "ru",
      Encoding: "utf-8",
      Receipt: receiptEncoded,
    };

    if (ROBOKASSA_TEST_MODE) {
      paymentFields.IsTest = "1";
    }

    return res.json({
      paymentId: invId,
      paymentForm: {
        action: "https://auth.robokassa.ru/Merchant/Index.aspx",
        method: "POST",
        fields: paymentFields,
      },
    });



  } catch (err) {
    console.error("Create Pro payment error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});


app.post("/api/payments/miro-export", authRequired, async (req, res) => {
  try {
    if (!ROBOKASSA_MERCHANT_LOGIN || !ROBOKASSA_PASSWORD_1) {
      return res.status(503).json({ error: "Payments are not configured" });
    }

    const { projectId } = req.body || {};

    if (!projectId) {
      return res.status(400).json({ error: "Missing projectId" });
    }

    const projectResult = await pool.query(
      `
      SELECT id, data
      FROM projects
      WHERE id = $1
      AND user_id = $2
      AND deleted_at IS NULL
      LIMIT 1
      `,
      [projectId, req.user.userId]
    );

    const project = projectResult.rows[0];

    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }

    const snapshot = {
      nodes: project.data?.nodes,
      edges: project.data?.edges,
    };

    if (!Array.isArray(snapshot.nodes) || !snapshot.nodes.length ||
        !Array.isArray(snapshot.edges)) {
      return res.status(400).json({ error: "Invalid project tree" });
    }

    
    const existingPayment = await pool.query(
      `
      SELECT id
      FROM payments
      WHERE user_id = $1
        AND project_id = $2
        AND plan = 'miro_export'
        AND status = 'paid'
        AND miro_tree_snapshot = $3::jsonb
      LIMIT 1
      `,
      [
        req.user.userId,
        project.id,
        JSON.stringify(snapshot),
      ]
    );

    if (existingPayment.rows.length > 0) {
      return res.json({
        alreadyPaid: true,
        projectId: project.id,
      });
    }


    const amount = "99.00";

    const result = await pool.query(
      `
      INSERT INTO payments (
        user_id, amount, currency, status, plan,
        duration_days, project_id, miro_tree_snapshot
      )
      VALUES ($1, $2, 'RUB', 'pending', 'miro_export', 0, $3, $4)
      RETURNING id
      `,
      [req.user.userId, amount, project.id, JSON.stringify(snapshot)]
    );

    const invId = result.rows[0].id;

    const receipt = {
      sno: "usn_income",
      items: [{
        name: "MetricTree - Miro export",
        quantity: 1,
        sum: 99,
        payment_method: "full_prepayment",
        payment_object: "service",
        tax: "none",
      }],
    };

    const receiptEncoded = encodeURIComponent(JSON.stringify(receipt));

    const signature = robokassaMd5(
      `${ROBOKASSA_MERCHANT_LOGIN}:${amount}:${invId}:${receiptEncoded}:${ROBOKASSA_PASSWORD_1}`
    );

    const paymentFields = {
      MerchantLogin: ROBOKASSA_MERCHANT_LOGIN,
      OutSum: amount,
      InvId: String(invId),
      Description: "MetricTree - Miro export",
      SignatureValue: signature,
      Culture: "ru",
      Encoding: "utf-8",
      Receipt: receiptEncoded,
    };

    if (ROBOKASSA_TEST_MODE) {
      paymentFields.IsTest = "1";
    }

    return res.json({
      paymentId: invId,
      paymentForm: {
        action: "https://auth.robokassa.ru/Merchant/Index.aspx",
        method: "POST",
        fields: paymentFields,
      },
    });
  } catch (err) {
    console.error("Create Miro export payment error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});


app.get("/api/payments/:id/status", authRequired, async (req, res) => {
  try {
    const paymentId = Number(req.params.id);

    if (!Number.isSafeInteger(paymentId) || paymentId <= 0) {
      return res.status(400).json({ error: "Invalid payment ID" });
    }

    const result = await pool.query(
      `
      SELECT id, status
      FROM payments
      WHERE id = $1 AND user_id = $2
      LIMIT 1
      `,
      [paymentId, req.user.userId]
    );

    const payment = result.rows[0];

    if (!payment) {
      return res.status(404).json({ error: "Payment not found" });
    }

    return res.json({
      paymentId: payment.id,
      status: payment.status,
    });
  } catch (err) {
    console.error("Payment status error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});


app.all("/api/payments/robokassa/result", async (req, res) => {
  const data = req.method === "GET" ? req.query : req.body;

  const outSum = String(data?.OutSum || "");
  const invId = String(data?.InvId || "");
  const signatureValue = String(data?.SignatureValue || "");

  if (!outSum || !invId || !signatureValue || !ROBOKASSA_PASSWORD_2) {
    return res.status(400).send("Bad request");
  }

  const expectedSignature = robokassaMd5(
    `${outSum}:${invId}:${ROBOKASSA_PASSWORD_2}`
  );

  if (!safeEqualHex(signatureValue, expectedSignature)) {
    return res.status(403).send("Invalid signature");
  }

    let client;

    try {
    client = await pool.connect();
    await client.query("BEGIN");

    const paymentResult = await client.query(
      `
      SELECT id, user_id, amount, status, plan, duration_days,
      project_id, miro_tree_snapshot
      FROM payments
      WHERE id = $1
      FOR UPDATE 
      `,
      [invId]
    );

    const payment = paymentResult.rows[0];

    if (!payment) {
      await client.query("ROLLBACK");
      return res.status(404).send("Payment not found");
    }

    if (Number(payment.amount).toFixed(2) !== Number(outSum).toFixed(2)) {
      await client.query("ROLLBACK");
      return res.status(400).send("Invalid amount");
    }

    if (payment.status === "paid") {
      await client.query("COMMIT");
      return res.send(`OK${invId}`);
    }

    if (payment.status !== "pending") {
    await client.query("ROLLBACK");
    return res.status(409).send("Payment is not pending");
    }

    if (
    payment.plan !== "operations" &&
    payment.plan !== "pro" &&
    payment.plan !== "miro_export"
    ) {
      await client.query("ROLLBACK");
      return res.status(400).send("Invalid plan");
    }

    if (payment.plan === "miro_export") {
    if (
    ![5, 99].includes(Number(payment.amount)) ||
    !payment.project_id ||
    !payment.miro_tree_snapshot
    ) {
    await client.query("ROLLBACK");
    return res.status(400).send("Invalid Miro export payment");
    }
    }

    
    if (payment.plan === "miro_export") {
      // Сериализуем подтверждения покупок одного дерева.
      await client.query(
      `
      SELECT pg_advisory_xact_lock(
      hashtextextended(
      $1::text || ':' || $2::text || ':' || md5($3::jsonb::text),
      0
      )
      )
      `,
      [
      payment.user_id,
      payment.project_id,
      JSON.stringify(payment.miro_tree_snapshot),
      ]
      );

      const duplicateResult = await client.query(
        `
        SELECT id
        FROM payments
        WHERE user_id = $1
          AND project_id = $2
          AND plan = 'miro_export'
          AND status = 'paid'
          AND miro_tree_snapshot = $3::jsonb
          AND id <> $4
        LIMIT 1
        `,
        [
          payment.user_id,
          payment.project_id,
          JSON.stringify(payment.miro_tree_snapshot),
          payment.id,
        ]
      );

      if (duplicateResult.rows.length > 0) {
      await client.query(
      `
      UPDATE payments
      SET status = 'paid',
        paid_at = now(),
        miro_tree_snapshot = NULL,
        duplicate_of_payment_id = $2
      WHERE id = $1
      `,
      [payment.id, duplicateResult.rows[0].id]
      );

        await client.query("COMMIT");
        return res.send(`OK${invId}`);
      }
    }



    await client.query(
      `
      UPDATE payments
      SET status = 'paid',
          paid_at = now()
      WHERE id = $1
      `,
      [payment.id]
    );

    if (payment.plan === "operations" || payment.plan === "pro") {  
    const creditResult = await client.query(
    `
    UPDATE credit_balances
    SET
    paid_credits = paid_credits + $2,
    updated_at = now()
    WHERE user_id = $1
    RETURNING paid_credits
    `,
    [payment.user_id, PAID_PACKAGE_CREDITS]
    );

    if (creditResult.rowCount !== 1) {
    throw new Error("Не удалось начислить AI-кредиты");
    }

    // Пожизненный доступ к экспорту Miro после покупки Pro
    const accessResult = await client.query(
    `
    UPDATE users
    SET miro_lifetime_access = TRUE
    WHERE id = $1
    `,
    [payment.user_id]
    );

if (accessResult.rowCount !== 1) {
  throw new Error("Не удалось выдать пожизненный доступ к Miro");
}
    }
    await client.query("COMMIT");

    return res.send(`OK${invId}`);
  } catch (err) {
    if (client) await client.query("ROLLBACK");
    console.error("Robokassa ResultURL error:", err);
    return res.status(500).send("Internal server error");
    } finally {
    client?.release();
    }
});

app.get("/api/payments/robokassa/success", (req, res) => {
  return res.redirect("https://metrictree.ru/?payment=success");
});

app.get("/api/payments/robokassa/fail", (req, res) => {
  return res.redirect("https://metrictree.ru/?payment=fail");
});


// -----------------------
// PROJECTS
// -----------------------

app.get("/api/projects", authRequired, async (req, res) => {
  try {
    const result = await pool.query(
      `
      SELECT id, name, created_at, updated_at
      FROM projects
      WHERE user_id = $1
      AND deleted_at IS NULL
      ORDER BY updated_at DESC
      `,
      [req.user.userId]
    );

    res.json(result.rows);
  } catch (err) {
    console.error("Projects list error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

app.get("/api/projects/:id", authRequired, async (req, res) => {
  try {
    const result = await pool.query(
      `
      SELECT id, name, data
      FROM projects
      WHERE id = $1
      AND user_id = $2
      AND deleted_at IS NULL
      LIMIT 1
      `,
      [req.params.id, req.user.userId]
    );

    const project = result.rows[0];

    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }

    res.json(project);
  } catch (err) {
    console.error("Project load error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

app.post("/api/projects", authRequired, async (req, res) => {
  try {
    const { name, data } = req.body || {};

    if (!name || !data) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    const result = await pool.query(
      `
      INSERT INTO projects (user_id, name, data)
      VALUES ($1, $2, $3)
      RETURNING id, name, created_at, updated_at
      `,
      [req.user.userId, name, data]
    );

    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error("Project create error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

app.put("/api/projects/:id", authRequired, async (req, res) => {
  try {
    const { data } = req.body || {};

    const result = await pool.query(
      `
      UPDATE projects
      SET data = $1
      WHERE id = $2
      AND user_id = $3
      AND deleted_at IS NULL
      RETURNING id, name, created_at, updated_at
      `,
      [data, req.params.id, req.user.userId]
    );

    if (!result.rows[0]) {
      return res.status(404).json({ error: "Project not found" });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error("Project update error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

app.delete("/api/projects/:id", authRequired, async (req, res) => {
  try {
    const result = await pool.query(
      `
      UPDATE projects
      SET deleted_at = NOW()
      WHERE id = $1
      AND user_id = $2
      AND deleted_at IS NULL
      RETURNING id
      `,
      [req.params.id, req.user.userId]
    );

    if (!result.rows[0]) {
      return res.status(404).json({ error: "Project not found" });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error("Project delete error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// -----------------------
// FEEDBACK
// -----------------------

app.post("/api/feedback", async (req, res) => {
  try {
    const { source, answers, createdAt } = req.body || {};

    const isGenerationFeedback = source === "generate_tree";

    const missingRequiredFields =
    !source ||
    !answers?.task?.trim() ||
    (isGenerationFeedback
    ? !answers?.returnReason?.trim()
    : !answers?.nextStep?.trim());

if (missingRequiredFields) {
  return res.status(400).json({ error: "Missing required fields" });
}

    await pool.query(
  `
  INSERT INTO feedback
    (
      source,
      task,
      next_step,
      reuse_score,
      contact,
      usefulness,
      return_reason,
      paid_feature,
      created_at
    )
  VALUES
    ($1, $2, $3, $4, $5, $6, $7, $8, $9)
  `,
  [
    source,
    answers.task,
    answers.nextStep,
    answers.reuseScore ? Number(answers.reuseScore) : null,
    answers.contact || null,
    answers.usefulness ? Number(answers.usefulness) : null,
    answers.returnReason || null,
    answers.paidFeature || null,
    createdAt || new Date().toISOString(),
  ]
);

    res.json({ ok: true });
  } catch (err) {
    console.error("Feedback error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});



// -----------------------
// GUEST GENERATION ANALYTICS
// -----------------------

app.post("/api/analytics/guest-generation", async (req, res) => {
  const token = req.cookies[COOKIE_NAME];

  if (token) {
    try {
      jwt.verify(token, process.env.JWT_SECRET);
      return res.status(403).json({ error: "Guests only" });
    } catch {
      return res.status(401).json({ error: "Invalid session" });
    }
  }

  const description = req.body?.description;

  if (
    typeof description !== "string" ||
    !description.trim() ||
    description.length > 10000
  ) {
    return res.status(400).json({ error: "Invalid description" });
  }

  try {
    await pool.query(
      "INSERT INTO generation_analytics (description) VALUES ($1)",
      [description.trim()]
    );

    return res.json({ ok: true });
  } catch (err) {
    console.error("Guest generation analytics error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});
// -----------------------
// CLOUD.RU / GPT
// -----------------------

const CLOUDRU_MODELS = {
  "gpt-4.1": "openai/gpt-4.1",
  "gpt-5.5": "openai/gpt-5.5",
  "claude-sonnet-4.6": "anthropic/claude-sonnet-4.6",
  "gigachat-3.5": "ai-sage/GigaChat3.5-432B-A28B",
  "deepseek-v4-pro": "deepseek-ai/DeepSeek-V4-Pro",
};

app.post("/api/openai", async (req, res) => {
  try {
        const { temperature, model, ...body } = req.body;

        const operation = req.get("X-MetricTree-Operation");

    const allowedOperations = new Set([
    "generate",
    "insight",
    "suggestion",
    "experiment",
    "prioritization",
    "metric_description",
    ]);

    if (!operation || !allowedOperations.has(operation)) {
      return res.status(400).json({
        error: "Invalid or missing AI operation",
      });
    }

        const token = req.cookies[COOKIE_NAME];
        if (model === "yandexgpt-5.1") {
  if (!process.env.YANDEX_LLM_API_KEY || !process.env.YANDEX_FOLDER_ID) {
    return res.status(503).json({
      error: "YandexGPT is not configured",
    });
  }

  
}

    if (operation !== "generate") {
      if (!token) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      try {
        req.user = jwt.verify(token, process.env.JWT_SECRET);
      } catch {
        return res.status(401).json({ error: "Invalid session" });
      }
    }

    if (operation === "generate" && token) {
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ error: "Invalid session" });
  }

  const generationId = req.get("X-MetricTree-Generation-Id");

  if (!generationId) {
    return res.status(400).json({
      error: "Missing generation ID",
    });
  }

  const result = await pool.query(
    `
    UPDATE ai_operations
    SET calls_used = calls_used + 1
    WHERE id = $1
      AND user_id = $2
      AND operation = 'generate'
      AND expires_at > now()
      AND calls_used < max_calls
    RETURNING id, calls_used, max_calls
    `,
    [generationId, req.user.userId]
  );

  if (result.rows.length === 0) {
    return res.status(403).json({
      error: "Invalid or expired generation",
    });
  }
}


    if (operation !== "generate") {
    const requestedModel = model || "gpt-4.1";
    const cost = CREDIT_COSTS[operation]?.[requestedModel];

    if (!cost) {
    return res.status(400).json({
      error: "Invalid model or operation",
    });
    }

    const credits = await consumeCredits(req.user.userId, cost);

    if (!credits.ok) {
    return res.status(429).json({
      error: "Insufficient credits",
      type: operation,
      left: 0,
    });
    }
    }

    if (model === "yandexgpt-5.1") {
  const apiRes = await fetch(
    "https://ai.api.cloud.yandex.net/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Api-Key ${process.env.YANDEX_LLM_API_KEY}`,
        "OpenAI-Project": process.env.YANDEX_FOLDER_ID,
      },
      body: JSON.stringify({
        ...body,
        model: `gpt://${process.env.YANDEX_FOLDER_ID}/yandexgpt-5.1`,
        temperature: temperature ?? 0.3,
        max_tokens: 8192,
        stream: false,
      }),
    }
  );

  const text = await apiRes.text();

  if (!apiRes.ok) {
    console.error("YandexGPT upstream error", {
      status: apiRes.status,
    });
  }

  return res.status(apiRes.status)
    .type("application/json")
    .send(text);
}

    // GPT-4.1 is the default model for the RU version.
    const requestedModel = model || "gpt-4.1";
    const cloudModel = CLOUDRU_MODELS[requestedModel];

    if (!cloudModel) {
      return res.status(400).json({
        error: "Unsupported model",
        model: requestedModel,
      });
    }

    const payload = {
    ...body,
    model: cloudModel,
    };

    // Claude в Cloud.ru не поддерживает response_format: json_object.
    // JSON-формат уже явно задан в system prompt.
    if (cloudModel.startsWith("anthropic/")) {
    delete payload.response_format;
    payload.max_tokens = 8192;
    }

    const apiRes = await fetch(
      "https://foundation-models.api.cloud.ru/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.CLOUDRU_API_KEY}`,
        },
        body: JSON.stringify(payload),
      }
    );

    const text = await apiRes.text();

    if (!apiRes.ok) {
      console.error("Cloud.ru upstream error", {
        status: apiRes.status,
        model: cloudModel,
        body: text,
      });
    }

    res.status(apiRes.status);
    res.type("application/json");
    res.send(text);
  } catch (err) {
    console.error("Cloud.ru proxy error:", err);

    res.status(500).json({
      error: "Proxy error",
      details: String(err),
    });
  }
});

// -----------------------
// MIRO OAUTH START
// -----------------------

app.get("/api/miro/oauth/start", (req, res) => {
  // Перенаправляем пользователя на прокси в Казахстане
  const proxyAuthUrl = `https://miro-connect.metrictree.ru/api/miro/oauth/start?returnUrl=${encodeURIComponent('https://metrictree.ru')}`;
  res.redirect(proxyAuthUrl);
});

// -----------------------
// MIRO OAUTH CALLBACK
// -----------------------

app.get("/api/miro/oauth/callback", async (req, res) => {
  try {
    const code = req.query.code;
    const state = req.query.state;
    const cookieState = req.cookies.miro_oauth_state;

    if (!code) {
      return res.status(400).send("Missing code");
    }

    if (!state || !cookieState || state !== cookieState) {
      return res.status(400).send("Bad OAuth state");
    }

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: process.env.MIRO_CLIENT_ID,
      client_secret: process.env.MIRO_CLIENT_SECRET,
      redirect_uri: process.env.MIRO_REDIRECT_URI,
      code,
    });

    const tokenRes = await fetch("https://api.miro.com/v1/oauth/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });

    const text = await tokenRes.text();

    if (!tokenRes.ok) {
      console.error("Miro token error:", text);
      return res.status(500).send(text);
    }

    const tokens = JSON.parse(text);
    const accessToken = tokens.access_token;

    if (!accessToken) {
      return res.status(500).send("No access_token in response");
    }

    res.clearCookie("miro_oauth_state", {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
    });

    res.cookie("miro_access_token", accessToken, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: "/",
    });

    res.redirect(`${process.env.APP_URL || "https://metrictree.ru"}/?miro=connected`);
  } catch (err) {
    console.error("Miro callback error:", err);
    res.status(500).send("Callback error");
  }
});

// -----------------------
// MIRO BOARDS
// -----------------------

app.get("/api/miro/boards", async (req, res) => {
  const accessToken = req.cookies.miro_access_token;

  if (!accessToken) {
    return res.status(401).json({ error: "Not connected to Miro" });
  }

  const r = await fetch("https://api.miro.com/v2/boards?limit=50", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  const text = await r.text();

  res.status(r.status);
  res.type("application/json");
  res.send(text);
});

app.get("/api/miro/purchases", authRequired, async (req, res) => {
  try {
    const userId = req.user.userId;

    const userResult = await pool.query(
      `SELECT miro_lifetime_access
       FROM users
       WHERE id = $1`,
      [userId]
    );

    if (!userResult.rows.length) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const purchasesResult = await pool.query(
      `
      SELECT
        p.id,
        p.project_id,
        pr.name AS project_name,
        p.created_at,
        (
          pr.id IS NOT NULL
          AND pr.deleted_at IS NULL
          AND pr.data->'nodes' = p.miro_tree_snapshot->'nodes'
          AND pr.data->'edges' = p.miro_tree_snapshot->'edges'
        ) AS export_available
      FROM payments p
      LEFT JOIN projects pr
        ON pr.id = p.project_id
       AND pr.user_id = p.user_id
      WHERE p.user_id = $1
        AND p.plan = 'miro_export'
        AND p.status = 'paid'
        AND p.miro_tree_snapshot IS NOT NULL
      ORDER BY p.created_at DESC
      `,
      [userId]
    );

    return res.json({
      lifetimeAccess: Boolean(userResult.rows[0].miro_lifetime_access),
      purchases: purchasesResult.rows.map((row) => ({
        id: row.id,
        projectId: row.project_id,
        projectName: row.project_name || "Удалённый проект",
        purchasedAt: row.created_at,
        exportAvailable: row.export_available,
      })),
    });
  } catch (err) {
    console.error("Miro purchases error:", err);
    return res.status(500).json({ error: "Failed to load Miro purchases" });
  }
});

app.post("/api/miro/export-access", authRequired, async (req, res) => {
  try {
    const { projectId, nodes, edges } = req.body || {};

    if (projectId) {
    const projectResult = await pool.query(
    `
    SELECT id
    FROM projects
    WHERE id = $1
      AND user_id = $2
      AND deleted_at IS NULL
    LIMIT 1
    `,
    [projectId, req.user.userId]
    );

    if (!projectResult.rows.length) {
    return res.status(404).json({ error: "Project not found" });
    }
    }

    const userResult = await pool.query(
      `
      SELECT miro_lifetime_access
      FROM users
      WHERE id = $1
      `,
      [req.user.userId]
    );

    if (!userResult.rows.length) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    if (MIRO_EXPORT_FREE) {
    return res.json({ allowed: true, reason: "free_promo" });
    }

    if (userResult.rows[0].miro_lifetime_access) {
      return res.json({ allowed: true, reason: "pro" });
    }

    if (
      !projectId ||
      !Array.isArray(nodes) ||
      !Array.isArray(edges)
    ) {
      return res.status(400).json({ error: "Invalid project data" });
    }

    const result = await pool.query(
      `
      SELECT 1
      FROM payments p
      JOIN projects pr
      ON pr.id = p.project_id
      AND pr.user_id = p.user_id
      AND pr.deleted_at IS NULL
      WHERE p.user_id = $1
        AND p.project_id = $2
        AND p.plan = 'miro_export'
        AND p.status = 'paid'
        AND p.miro_tree_snapshot = jsonb_build_object(
          'nodes', $3::jsonb,
          'edges', $4::jsonb
        )
        AND pr.data->'nodes' = $3::jsonb
        AND pr.data->'edges' = $4::jsonb
      LIMIT 1
      `,
      [
        req.user.userId,
        projectId,
        JSON.stringify(nodes),
        JSON.stringify(edges),
      ]
    );

    return res.json({
      allowed: result.rows.length > 0,
      reason: result.rows.length > 0 ? "paid_tree" : "payment_required",
    });
  } catch (err) {
    console.error("Miro export access error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});


// -----------------------
// MIRO EXPORT
// -----------------------

app.post("/api/miro/export", authRequired, async (req, res) => {
  try {
    const { projectId, nodes, edges } = req.body || {};

    // 1. Проверка проекта
    if (projectId) {
      const projectResult = await pool.query(
        `SELECT id FROM projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL LIMIT 1`,
        [projectId, req.user.userId]
      );
      if (!projectResult.rows.length) {
        return res.status(404).json({ error: "Project not found" });
      }
    }

    // 2. Проверка доступа (оплата / Pro)
    const accessResult = await pool.query(
      `SELECT miro_lifetime_access FROM users WHERE id = $1`,
      [req.user.userId]
    );
    if (!accessResult.rows[0]) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    if (!MIRO_EXPORT_FREE && !accessResult.rows[0].miro_lifetime_access) {
      if (!projectId) {
        return res.status(402).json({ error: "Miro export requires payment", code: "MIRO_PAYMENT_REQUIRED" });
      }
      const paidResult = await pool.query(
        `SELECT 1 FROM payments p
         JOIN projects pr ON pr.id = p.project_id AND pr.user_id = p.user_id AND pr.deleted_at IS NULL
         WHERE p.user_id = $1 AND p.project_id = $2 AND p.plan = 'miro_export' AND p.status = 'paid'
           AND p.miro_tree_snapshot = jsonb_build_object('nodes', $3::jsonb, 'edges', $4::jsonb)
           AND pr.data->'nodes' = $3::jsonb AND pr.data->'edges' = $4::jsonb LIMIT 1`,
        [req.user.userId, projectId, JSON.stringify(nodes ?? null), JSON.stringify(edges ?? null)]
      );
      if (!paidResult.rows.length) {
        return res.status(402).json({ error: "Miro export requires payment", code: "MIRO_PAYMENT_REQUIRED" });
      }
    }

    // 3. Проверка токена
    const token = req.cookies.miro_access_token;
    if (!token) {
      return res.status(401).json({
        error: "Not connected to Miro",
        action: "redirect",
        redirectUrl: "/api/miro/oauth/start",
      });
    }

    const { boardId, options } = req.body || {};
    if (!boardId) return res.status(400).json({ error: "Missing boardId" });
    if (!Array.isArray(nodes) || !Array.isArray(edges)) {
      return res.status(400).json({ error: "nodes and edges must be arrays" });
    }

    // ========================================================
    // ТУМБЛЕР: Проверяем, включен ли прокси
    // ========================================================
    if (USE_MIRO_PROXY) {
      console.log("Используем прокси в Казахстане для экспорта...");
      
      const proxyPayload = { boardId, nodes, edges, options, miroToken: token };
      const bodyString = JSON.stringify(proxyPayload);
      const timestamp = String(Date.now());
      
      const signature = crypto
        .createHmac("sha256", MIRO_PROXY_SECRET)
        .update(`${timestamp}.${bodyString}`)
        .digest("hex");

      const proxyRes = await fetch(`${MIRO_PROXY_URL}/internal/miro/export`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Signature": signature,
          "X-Internal-Timestamp": timestamp,
        },
        body: bodyString,
      });

      const text = await proxyRes.text();
      if (!proxyRes.ok) {
        console.error("Miro proxy error", { status: proxyRes.status, body: text });
        return res.status(proxyRes.status).json({ error: "Miro export failed", details: text.slice(0, 500) });
      }
      return res.type("application/json").send(text);
    }

    // ========================================================
    // СТАРАЯ ЛОГИКА (если тумблер выключен)
    // ========================================================
    console.log("Используем старую прямую логику экспорта...");
    // ... (здесь должен быть ваш старый код с циклами for...of) ...
    // Если вы его удалили, просто оставьте заглушку:
    return res.status(501).json({ error: "Old export logic is disabled. Please enable USE_MIRO_PROXY." });

  } catch (err) {
    console.error("Miro export error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

app.listen(3001, "127.0.0.1", () => {
  console.log("MetricTree backend listening on 127.0.0.1:3001");
});