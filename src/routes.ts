import { Router, Request, Response } from 'express';
import userRoutes from '@/modules/users/user.routes';
import authRoutes from '@/modules/auth/auth.routes';
import reportRoutes from '@/modules/reports/report.routes';
import institutionRoutes from '@/modules/institutions/institution.routes';
import appealRoutes from '@/modules/appeals/appeal.routes';
import flagRoutes from '@/modules/flags/flag.routes';
import personRoutes from '@/modules/people/person.routes';
import adminRoutes from '@/modules/admin/admin.routes';
import evidenceRoutes from '@/modules/evidence/evidence.routes';
import statisticsRoutes from '@/modules/statistics/statistics.routes';
import { updateInstitutionResponse } from '@/modules/institutions/institutionResponse.controller';
import { authenticate, authorize } from '@/modules/auth/auth.middleware';
import { ensureDatabase } from '@/shared/http/database.middleware';
import { databaseState, pingDatabase } from '@/shared/config/database';
import { timingSafeEqual } from 'crypto';
import mongoose from 'mongoose';

const router = Router();

/**
 * Health endpoints (mounted before the DB guard so they can report an
 * outage instead of being blocked by it):
 *  GET /health/live  — liveness: process is up. Never touches the DB.
 *  GET /health/ready — readiness: 200 only when MongoDB answers a ping,
 *                      503 otherwise.
 *  GET /health       — readiness (same as /health/ready) for existing
 *                      monitors: it must NOT report healthy while the
 *                      database is down.
 */
router.get('/health/live', (_req: Request, res: Response) => {
	res.status(200).json({
		success: true,
		data: {
			status: 'ok',
			check: 'liveness',
			timestamp: new Date().toISOString(),
			service: 'Shighush API',
		},
	});
});

async function readiness(_req: Request, res: Response): Promise<void> {
	const dbUp = await pingDatabase();
	res.status(dbUp ? 200 : 503).json({
		success: dbUp,
		data: {
			status: dbUp ? 'healthy' : 'unhealthy',
			check: 'readiness',
			database: databaseState(),
			timestamp: new Date().toISOString(),
			service: 'Shighush API',
		},
		...(dbUp
			? {}
			: {
					message: 'সেবাটি সাময়িকভাবে অনুপলব্ধ।',
					error: {
						code: 'DATABASE_UNAVAILABLE',
						message: 'সেবাটি সাময়িকভাবে অনুপলব্ধ।',
					},
				}),
	});
}

router.get('/health/ready', readiness);
router.get('/health', readiness);

// Everything below needs the database. ensureDatabase is a readyState
// check when healthy; only a cold process awaits the cached connection.
router.use(ensureDatabase);

// Public routes
router.use('/auth', authRoutes);
router.use('/reports', reportRoutes);
router.use('/institutions', institutionRoutes);
router.use('/appeals', appealRoutes);
router.use('/flags', flagRoutes);
router.use('/people', personRoutes);
router.use('/statistics', statisticsRoutes);
router.use(evidenceRoutes); // Evidence has its own paths
router.patch(
	'/institution-responses/:id',
	authenticate,
	authorize('appeal:handle'),
	updateInstitutionResponse,
);

// TEMPORARY one-time maintenance: purge seed/sample reports approved by owner.
// Guarded by MAINTENANCE_SECRET env + hardcoded caseId allowlist. Remove after use.
const SEED_CASE_IDS = [
	'SHI-0001', 'SHI-0002', 'SHI-0003', 'SHI-0004', 'SHI-0005', 'SHI-0006',
	'SHI-0007', 'SHI-0008', 'শি-০০১১', 'শি-০০১২', 'শি-০০১৪', 'শি-০০১৬',
];
router.post('/maintenance/purge-seed-reports', async (req: Request, res: Response) => {
	const secret = process.env.MAINTENANCE_SECRET ?? '';
	const given = String(req.headers['x-maintenance-secret'] ?? '');
	const ok = secret.length >= 32 && given.length === secret.length &&
		timingSafeEqual(Buffer.from(given), Buffer.from(secret));
	if (!ok) { res.status(403).json({ success: false }); return; }
	const db = mongoose.connection.db;
	if (!db) { res.status(503).json({ success: false }); return; }
	const dryRun = req.body?.dryRun !== false;
	const reports = await db.collection('reports')
		.find({ caseId: { $in: SEED_CASE_IDS } }, { projection: { caseId: 1, status: 1, createdAt: 1 } })
		.toArray();
	const ids = reports.map((r) => r._id);
	const counts: Record<string, number> = {};
	for (const name of ['reports', 'evidences', 'flags', 'appeals', 'institutionresponses', 'people', 'institutions', 'users', 'auditlogs', 'notificationlogs', 'counters']) {
		counts[name] = await db.collection(name).countDocuments().catch(() => -1);
	}
	const dep: Record<string, number> = {};
	for (const name of ['evidences', 'flags', 'appeals', 'institutionresponses']) {
		dep[name] = await db.collection(name).countDocuments({ reportId: { $in: ids } });
	}
	const evidenceDocs = await db.collection('evidences')
		.find({ reportId: { $in: ids } }, { projection: { publicId: 1, storageKey: 1, redactedPublicId: 1, url: 1 } })
		.toArray();
	const people = await db.collection('people')
		.find({}, { projection: { name: 1, reportCount: 1, createdAt: 1 } }).toArray();
	if (dryRun) {
		res.json({ success: true, dryRun: true, matched: reports.map((r) => ({ id: String(r._id), caseId: r.caseId, status: r.status, createdAt: r.createdAt })), counts, dependents: dep, evidence: evidenceDocs, people });
		return;
	}
	const deleted: Record<string, number> = {};
	for (const name of ['evidences', 'flags', 'appeals', 'institutionresponses']) {
		deleted[name] = (await db.collection(name).deleteMany({ reportId: { $in: ids } })).deletedCount;
	}
	deleted.auditlogs = (await db.collection('auditlogs')
		.deleteMany({ targetId: { $in: ids.map(String) } })).deletedCount;
	if (req.body?.deletePeople === true) {
		deleted.people = (await db.collection('people').deleteMany({})).deletedCount;
	}
	deleted.reports = (await db.collection('reports').deleteMany({ _id: { $in: ids } })).deletedCount;
	// Recompute institution counters from remaining reports.
	const insts = await db.collection('institutions').find({}, { projection: { _id: 1 } }).toArray();
	for (const inst of insts) {
		const total = await db.collection('reports').countDocuments({ institutionId: inst._id });
		const verified = await db.collection('reports').countDocuments({
			institutionId: inst._id,
			verificationLevel: { $in: ['evidence_attached', 'corroborated', 'official_record'] },
		});
		await db.collection('institutions').updateOne(
			{ _id: inst._id }, { $set: { reportCount: total, verifiedReportCount: verified } });
	}
	const after: Record<string, number> = {};
	for (const name of Object.keys(counts)) {
		after[name] = await db.collection(name).countDocuments().catch(() => -1);
	}
	res.json({ success: true, dryRun: false, deleted, evidence: evidenceDocs, countsBefore: counts, countsAfter: after });
});

// Protected routes
router.use('/users', userRoutes);
router.use('/admin', adminRoutes);

export default router;
