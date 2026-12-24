import type { Request, Response } from 'express';
import { getUserByUsername } from '../services/userService.js';
import type { BearerKey } from '../types/index.js';
import { getServerDao } from '../dao/DaoFactory.js';
import { authorizationService, type RequestPrincipal } from '../services/authorizationService.js';
import {
  FeishuLoginError,
  cancelFeishuLogin,
  getFeishuLoginStatus,
  startFeishuLogin,
} from '../services/feishuLoginService.js';

// Principal is supplied exclusively by dashboard authentication, never the URL/body.
const principal = (req: Request) => (req as Request & { user?: RequestPrincipal }).user;

// Management credentials authorize the actor; the browser flow and binding target the named user.
const resolveUser = async (req: Request, res: Response, managed: boolean) => {
  const actor = principal(req);
  if (!managed) {
    if (!actor || actor.credentialEligible === false) {
      res.status(401).json({ success: false });
      return;
    }
    return actor;
  }
  const key = (req as Request & { bearerKey?: BearerKey }).bearerKey;
  const systemKey = key && key.kind !== 'user' && key.accessType === 'all';
  if (!actor?.isAdmin || (actor.credentialEligible === false && !systemKey)) {
    res.status(403).json({ success: false, message: 'Authenticated admin privileges required' });
    return;
  }
  const user = await getUserByUsername(req.params.username);
  if (!user) res.status(404).json({ success: false, message: 'User not found' });
  return user;
};

const respondError = (res: Response, error: unknown) => {
  if (error instanceof FeishuLoginError) {
    const statusByCode: Partial<Record<FeishuLoginError['code'], number>> = {
      conflict: 409,
      limit: 429,
    };
    res
      .status(statusByCode[error.code] ?? 400)
      .json({ success: false, message: error.message });
    return;
  }
  res.status(500).json({ success: false, message: 'Unable to run the Feishu authorization flow' });
};

const loadServer = async (req: Request, res: Response, user: RequestPrincipal) => {
  const server = await getServerDao().findById(req.params.name);
  if (!server || !authorizationService.can('server.discover', server, user)) {
    res.status(404).json({ success: false, message: 'Server not available' });
    return;
  }
  return server;
};

const startFlow = async (req: Request, res: Response, managed: boolean): Promise<void> => {
  try {
    const user = await resolveUser(req, res, managed);
    if (!user) return;
    const server = await loadServer(req, res, user);
    if (!server) return;
    startFeishuLogin(server, user.username);
    res.json({ success: true, data: { phase: 'starting' } });
  } catch (error) {
    respondError(res, error);
  }
};

const getStatus = async (req: Request, res: Response, managed: boolean): Promise<void> => {
  try {
    const user = await resolveUser(req, res, managed);
    if (!user) return;
    res.json({ success: true, data: getFeishuLoginStatus(user.username) });
  } catch (error) {
    respondError(res, error);
  }
};

const cancelFlow = async (req: Request, res: Response, managed: boolean): Promise<void> => {
  try {
    const user = await resolveUser(req, res, managed);
    if (!user) return;
    res.json({ success: true, data: { cancelled: cancelFeishuLogin(user.username) } });
  } catch (error) {
    respondError(res, error);
  }
};

export const startMyFeishuLogin = (req: Request, res: Response) => startFlow(req, res, false);
export const getMyFeishuLoginStatus = (req: Request, res: Response) => getStatus(req, res, false);
export const cancelMyFeishuLogin = (req: Request, res: Response) => cancelFlow(req, res, false);
export const startUserFeishuLogin = (req: Request, res: Response) => startFlow(req, res, true);
export const getUserFeishuLoginStatus = (req: Request, res: Response) => getStatus(req, res, true);
export const cancelUserFeishuLogin = (req: Request, res: Response) => cancelFlow(req, res, true);
