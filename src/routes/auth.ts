import { Router, type Response } from "express";
import { z } from "zod";
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  USERNAME_REGEX,
} from "@zephren/common-tcg";
import {
  getSessionCookieOptions,
  requireAccountMiddleware,
  type SessionCookieConfig,
} from "../middleware/auth";
import {
  AccountService,
  AccountServiceError,
  DEFAULT_SESSION_COOKIE_NAME,
  DEFAULT_SESSION_TTL_MS,
} from "../services/accountService";

const credentialsSchema = z.object({
  username: z.string().trim().min(1, "Username is required."),
  password: z.string().min(1, "Password is required."),
});

const registerSchema = z.object({
  username: z
    .string()
    .trim()
    .regex(
      USERNAME_REGEX,
      `Username must be ${USERNAME_MIN_LENGTH}-${USERNAME_MAX_LENGTH} characters and contain only letters, numbers, underscores, or hyphens.`,
    ),
  password: z
    .string()
    .min(
      PASSWORD_MIN_LENGTH,
      `Password must be at least ${PASSWORD_MIN_LENGTH} characters.`,
    )
    .max(
      PASSWORD_MAX_LENGTH,
      `Password must be at most ${PASSWORD_MAX_LENGTH} characters.`,
    ),
});

const updateUsernameSchema = z.object({
  username: z
    .string()
    .trim()
    .regex(
      USERNAME_REGEX,
      `Username must be ${USERNAME_MIN_LENGTH}-${USERNAME_MAX_LENGTH} characters and contain only letters, numbers, underscores, or hyphens.`,
    ),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required."),
  newPassword: z
    .string()
    .min(
      PASSWORD_MIN_LENGTH,
      `New password must be at least ${PASSWORD_MIN_LENGTH} characters.`,
    )
    .max(
      PASSWORD_MAX_LENGTH,
      `New password must be at most ${PASSWORD_MAX_LENGTH} characters.`,
    ),
});

function handleAuthError(error: unknown, res: Response): void {
  if (error instanceof AccountServiceError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  const message =
    error instanceof Error ? error.message : "Internal server error";
  res.status(500).json({ error: message });
}

/**
 * Builds the Express router for player account registration, login, session lookup,
 * logout, username updates, and password rotation.
 */
export function createAuthRouter(
  accountService: AccountService,
  cookieConfig?: SessionCookieConfig,
): Router {
  const router = Router();
  const cookieName =
    cookieConfig?.sessionCookieName ?? DEFAULT_SESSION_COOKIE_NAME;
  const sessionTtlMs = cookieConfig?.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;

  router.get("/auth/me", (req, res) => {
    res.status(200).json({ account: req.account ?? null });
  });

  router.post("/auth/register", async (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid registration input.",
      });
      return;
    }

    try {
      const { account, sessionToken } = await accountService.register(
        parsed.data.username,
        parsed.data.password,
      );
      res.cookie(cookieName, sessionToken, getSessionCookieOptions(sessionTtlMs));
      res.status(201).json({ account });
    } catch (error) {
      handleAuthError(error, res);
    }
  });

  router.post("/auth/login", async (req, res) => {
    const parsed = credentialsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid login input.",
      });
      return;
    }

    try {
      const { account, sessionToken } = await accountService.login(
        parsed.data.username,
        parsed.data.password,
      );
      res.cookie(cookieName, sessionToken, getSessionCookieOptions(sessionTtlMs));
      res.status(200).json({ account });
    } catch (error) {
      handleAuthError(error, res);
    }
  });

  router.post("/auth/logout", (req, res) => {
    const rawToken = req.cookies?.[cookieName];
    if (typeof rawToken === "string" && rawToken.length > 0) {
      accountService.logout(rawToken);
    }

    res.clearCookie(cookieName, {
      ...getSessionCookieOptions(sessionTtlMs),
      maxAge: undefined,
    });
    res.status(200).json({ ok: true });
  });

  router.patch("/auth/username", requireAccountMiddleware, (req, res) => {
    const parsed = updateUsernameSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid username.",
      });
      return;
    }

    try {
      const account = accountService.updateUsername(
        req.account!.id,
        parsed.data.username,
      );
      res.status(200).json({ account });
    } catch (error) {
      handleAuthError(error, res);
    }
  });

  router.post(
    "/auth/password",
    requireAccountMiddleware,
    async (req, res) => {
      const parsed = changePasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? "Invalid password input.",
        });
        return;
      }

      try {
        await accountService.changePassword(
          req.account!.id,
          parsed.data.currentPassword,
          parsed.data.newPassword,
          req.sessionTokenHash,
        );
        res.status(200).json({ ok: true });
      } catch (error) {
        handleAuthError(error, res);
      }
    },
  );

  return router;
}
