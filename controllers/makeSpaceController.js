import asyncHandler from '../middleware/asyncHandler.js';
import { adminMoves, checkMoves, getMove, makeSpaceOverview, moveHistory, setSourceSkipped, startMove, updateMove } from '../utils/makeSpace.js';

export const overview = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ data: await makeSpaceOverview(req.user, req.query.progress !== '0') });
});
export const check = asyncHandler(async (req, res) => res.json({ data: await checkMoves(req.user) }));
export const skip = asyncHandler(async (req, res) => res.json({ data: await setSourceSkipped(req.user, req.params.id, true) }));
export const restore = asyncHandler(async (req, res) => res.json({ data: await setSourceSkipped(req.user, req.params.id, false, req.query.day) }));
export const start = asyncHandler(async (req, res) => res.json({ data: await startMove(req.user, req.body || {}) }));
export const move = asyncHandler(async (req, res) => res.json({ data: await getMove(req.user, req.params.id) }));
export const update = asyncHandler(async (req, res) => res.json({ data: await updateMove(req.user, req.params.id, req.body || {}) }));
export const history = asyncHandler(async (req, res) => res.json({ data: await moveHistory(req.user) }));
export const adminList = asyncHandler(async (req, res) => res.json({ data: await adminMoves(req.query) }));
