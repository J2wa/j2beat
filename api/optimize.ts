import { withAdminGeminiKey } from '../server/adminGeminiKeys.js';
import { timingSafeEqual } from 'node:crypto';
import { requireAdmin } from '../server/auth.js';
import {
  exportTrainingDatasetJsonl,
  getActivePlaybook,
  getEvolutionMetrics,
  listOptimizationJobs,
  listPlaybooks,
  promotePlaybook,
  rollbackPlaybook,
} from '../server/supabase.js';
import { runMetaOptimizer } from '../server/swarm/optimizer.js';

export const config = { maxDuration: 300 };

function isCronAuthorized(req: any): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const supplied = Buffer.from(String(req.headers?.authorization ?? ''));
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');

  // Support Vercel Cron scheduled invocation on GET or POST with CRON_SECRET.
  if (isCronAuthorized(req) && (req.method === 'GET' || req.method === 'POST')) {
    try {
      const report = await runMetaOptimizer({ triggeredBy: 'vercel-cron', force: false });
      return res.status(200).json(report);
    } catch (error) {
      return res.status(502).json({ error: error instanceof Error ? error.message : 'Scheduled optimization failed.' });
    }
  }

  const admin = requireAdmin(req, res);
  if (!admin) return;

  if (req.method === 'GET') {
    const format = req.query?.export;
    if (format === 'sft' || format === 'dpo') {
      const jsonl = await exportTrainingDatasetJsonl(format);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="aces-music-${format}.jsonl"`);
      return res.status(200).send(jsonl);
    }

    const [metrics, activePlaybook, playbooks, jobs] = await Promise.all([
      getEvolutionMetrics(),
      getActivePlaybook(),
      listPlaybooks(15),
      listOptimizationJobs(15),
    ]);
    return res.status(200).json({ metrics, activePlaybook, playbooks, jobs });
  }

  if (req.method === 'POST') {
    try {
      const report = await runMetaOptimizer({
        triggeredBy: admin.name,
        force: Boolean(req.body?.force),
      });
      return res.status(200).json(report);
    } catch (error) {
      return res.status(502).json({ error: error instanceof Error ? error.message : 'Optimization run failed.' });
    }
  }

  if (req.method === 'PUT' || req.method === 'PATCH') {
    const { action, version } = req.body || {};
    if (!Number.isInteger(version) || version < 1) {
      return res.status(400).json({ error: 'Provide a valid numeric playbook version.' });
    }
    if (action === 'approve') {
      const updated = await promotePlaybook(version, admin.name);
      if (!updated) return res.status(503).json({ error: 'Could not promote playbook version.' });
      return res.status(200).json({ activePlaybook: updated });
    }
    if (action === 'rollback') {
      const updated = await rollbackPlaybook(version, admin.name);
      if (!updated) return res.status(503).json({ error: 'Could not roll back to specified playbook version.' });
      return res.status(200).json({ activePlaybook: updated });
    }
    return res.status(400).json({ error: 'Action must be approve or rollback.' });
  }

  res.setHeader('Allow', 'GET, POST, PUT, PATCH');
  return res.status(405).json({ error: 'Unsupported method.' });
}

export default withAdminGeminiKey(handler, req => req.method === 'POST' && !isCronAuthorized(req));
