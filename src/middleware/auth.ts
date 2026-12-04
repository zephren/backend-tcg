import type { CookieOptions, NextFunction, Request, Response } from "express";
import type { AccountProfile } from "@zephren/common-tcg";
import {
  AccountService,
  DEFAULT_SESSION_COOKIE_NAME,
  DEFAULT_SESSION_TTL_MS,
} from "../services/accountService";

declare global {
  namespace Express {
    interface Request {
      account?: AccountProfile;
      sessionTokenHash?: string;
    }
  }
}

export interface SessionCookieConfig {
  sessionCookieName?: string;
  sessionTtlMs?: number;
}

/**
 * Returns HTTP-only cookie attributes for the TCG player session cookie.
 * Uses SameSite=None with Secure so cross-site HTTPS requests include the session cookie.
 */
export function getSessionCookieOptions(
  sessionTtlMs: number = DEFAULT_SESSION_TTL_MS,
): CookieOptions {
  return {
    httpOnly: true,
    secure: true,
    sameSite: "none",
    path: "/",
    maxAge: sessionTtlMs,
  };
}

/**
 * Resolves the signed-in account from the session cookie if present.
 * Leaves guests unblocked so public routes and guest play continue seamlessly.
 */
export function createAttachAccountMiddleware(
  accountService: AccountService,
  sessionCookieName: string = DEFAULT_SESSION_COOKIE_NAME,
) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const rawToken = req.cookies?.[sessionCookieName];
    if (typeof rawToken === "string" && rawToken.length > 0) {
      const resolved = accountService.getSessionAccount(rawToken);
      if (resolved) {
        req.account = resolved.account;
        req.sessionTokenHash = resolved.tokenHash;
      }
    }
    next();
  };
}

/**
 * Enforces an authenticated player account on protected routes.
 */
export function requireAccountMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!req.account) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }
  next();
}
