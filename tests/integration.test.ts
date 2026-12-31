import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createHash } from 'crypto';
import { execFile } from 'child_process';
import express from 'express';
import fs from 'fs';
import path from 'path';

import app from '@/app';
import User from '@/modules/users/user.model';
import Report from '@/modules/reports/report.model';
import Appeal from '@/modules/appeals/appeal.model';
import Flag from '@/modules/flags/flag.model';
import Evidence from '@/modules/evidence/evidence.model';
import Person from '@/modules/people/person.model';
import Institution from '@/modules/institutions/institution.model';
import AuditLog from '@/modules/admin/auditLog.model';
import { nextCaseId } from '@/modules/reports/caseId.service';
import { hashSecretToken } from '@/shared/lib/secretToken';
import { createRateLimiter } from '@/shared/http/rateLimit.middleware';

/**
 * Integration tests against a real (in-memory) MongoDB.
 * Covers the critical paths: auth + revocation, users authz, JWT
 * fail-fast, error envelope, statistics leak, token hashing, consent,
 * moderator read scope, PII publish block, appeal/flag effects and
 * final-state guards, evidence auth/cap, candidates auth, query
 * injection/pagination bounds and the rate-limit seam.
 */

let mongo: MongoMemoryServer;
let adminToken = '';
let modAToken = '';
let modBToken = '';
let modAId = '';
let modBId = '';
let inactiveModId = '';

const STRONG = 'StrongPass1!x';

type JsonRecord = Record<string, unknown>;

function dataOf(body: JsonRecord): JsonRecord {
	return body.data as JsonRecord;
}

async function login(email: string, password = STRONG): Promise<string> {
	const res = await request(app)
		.post('/api/v1/auth/login')
		.send({ email, password });
	expect(res.status).toBe(200);
	return dataOf(res.body as JsonRecord).token as string;
}

function reportPayload(overrides: JsonRecord = {}): JsonRecord {
	return {
		title: 'ট্রেড লাইসেন্সে অতিরিক্ত টাকা দাবির অভিযোগ',
		institutionName: 'শিবচর উপজেলা পরিষদ',
		institutionNameUnknown: false,
		category: 'bribery',
		area: 'shibchar-sadar',
		officeName: 'শিবচর উপজেলা পরিষদ',
		incidentDate: '2026-12-01',
		incidentDatePrecision: 'exact',
		narrative:
			'ট্রেড লাইসেন্স নবায়নের জন্য নির্ধারিত ফি ছাড়াও অতিরিক্ত টাকা দাবি করা হয়েছে এবং টাকা না দিলে ফাইল আটকে থাকবে বলা হয়েছে।',
		moneyAmount: 2000,
		moneyType: 'requested',
		officialFee: 500,
		accusedDesignation: 'সহকারী কর্মকর্তা',
		serviceName: 'ট্রেড লাইসেন্স নবায়ন',
		enableAnonymousInbox: true,
		truthAcknowledged: true,
		policyAcknowledged: true,
		...overrides,
	};
}

async function makeReport(
	overrides: JsonRecord = {},
): Promise<InstanceType<typeof Report>> {
	const caseId = await nextCaseId();
	return Report.create({
		caseId,
		title: 'নমুনা অভিযোগের শিরোনাম',
		summary: 'নমুনা সারসংক্ষেপ',
		institutionName: 'শিবচর উপজেলা পরিষদ',
		category: 'bribery',
		area: 'shibchar-sadar',
		officeName: 'শিবচর উপজেলা পরিষদ',
		incidentDate: new Date('2026-12-01'),
		narrative:
			'মূল বিবরণ যা রিডাকশনের পরেও সংরক্ষিত থাকতে হবে এবং প্রকাশ্য বিবরণ থেকে আলাদা।',
		secretTokenHash: hashSecretToken('known-test-token'),
		status: 'received',
		verificationLevel: 'unverified',
		consent: {
			truthAcknowledged: true,
			policyAcknowledged: true,
			acknowledgedAt: new Date(),
		},
		statusHistory: [{ status: 'received', source: 'test', at: new Date() }],
		...overrides,
	});
}

async function publishReport(
	reportId: string,
	token: string,
	overrides: JsonRecord = {},
) {
	return request(app)
		.patch(`/api/v1/reports/${reportId}/status`)
		.set('Authorization', `Bearer ${token}`)
		.send({
			decision: 'publish',
			verificationLevel: 'corroborated',
			publicTitle: 'প্রকাশযোগ্য শিরোনাম',
			publicSummary: 'প্রকাশযোগ্য সারসংক্ষেপ',
			publicNarrative:
				'যাচাই শেষে প্রকাশযোগ্য নিরাপদ বিবরণ এখানে দেওয়া হয়েছে।',
			redactionNotes: 'ব্যক্তিগত তথ্য সরানো হয়েছে',
			piiAttested: true,
			...overrides,
		});
}

beforeAll(async () => {
	// Keep the in-memory DB under the workspace: /tmp may be a small
	// tmpfs where MongoDB refuses to start (500MB minimum free space).
	const dbPath = path.join(process.cwd(), '.tmp', 'mongo-test');
	fs.mkdirSync(dbPath, { recursive: true });
	mongo = await MongoMemoryServer.create({ instance: { dbPath } });
	await mongoose.connect(mongo.getUri());
	await Promise.all([
		User.syncIndexes(),
		Report.syncIndexes(),
		Appeal.syncIndexes(),
		Flag.syncIndexes(),
		Evidence.syncIndexes(),
		Person.syncIndexes(),
		Institution.syncIndexes(),
	]);

	await User.create({
		name: 'Admin',
		email: 'admin@test.local',
		password: STRONG,
		role: 'Admin',
	});
	const modA = await User.create({
		name: 'Moderator A',
		email: 'moda@test.local',
		password: STRONG,
		role: 'Moderator',
	});
	const modB = await User.create({
		name: 'Moderator B',
		email: 'modb@test.local',
		password: STRONG,
		role: 'Moderator',
	});
	const inactive = await User.create({
		name: 'Inactive Mod',
		email: 'inactive@test.local',
		password: STRONG,
		role: 'Moderator',
		isActive: false,
	});
	modAId = modA._id.toString();
	modBId = modB._id.toString();
	inactiveModId = inactive._id.toString();
	adminToken = await login('admin@test.local');
	modAToken = await login('moda@test.local');
	modBToken = await login('modb@test.local');
});

afterAll(async () => {
	await mongoose.disconnect();
	await mongo.stop();
	fs.rmSync(path.join(process.cwd(), 'uploads'), {
		recursive: true,
		force: true,
	});
	fs.rmSync(path.join(process.cwd(), '.tmp'), {
		recursive: true,
		force: true,
	});
});

describe('health, envelope, fail-fast, rate-limit seam', () => {
	it('liveness and readiness are distinct; root does not claim healthy', async () => {
		const live = await request(app).get('/api/v1/health/live');
		expect(live.status).toBe(200);
		expect(dataOf(live.body).status).toBe('ok');

		const ready = await request(app).get('/api/v1/health/ready');
		expect(ready.status).toBe(200);
		expect(dataOf(ready.body).status).toBe('healthy');

		const health = await request(app).get('/api/v1/health');
		expect(health.status).toBe(200);
		expect(dataOf(health.body).status).toBe('healthy');

		const root = await request(app).get('/');
		expect(root.status).toBe(200);
		expect(dataOf(root.body).status).toBe('ok');
	});

	it('errors use one JSON envelope with request id', async () => {
		const res = await request(app)
			.get('/api/v1/does-not-exist')
			.set('X-Request-Id', 'test-request-123');
		expect(res.status).toBe(404);
		expect(res.body.success).toBe(false);
		expect(res.body.error.code).toBe('NOT_FOUND');
		expect(res.body.requestId).toBe('test-request-123');
		expect(res.headers['x-request-id']).toBe('test-request-123');
		expect(res.text).not.toContain('at Object.');
	});

	it('JWT secret is fail-fast (no fallback secret)', async () => {
		const result = await new Promise<{ code: number; stderr: string }>(
			(resolve) => {
				execFile(
					process.execPath,
					[
						'--import',
						'tsx',
						'-e',
						"import('./src/shared/config/environment.ts').then(()=>process.exit(0))",
					],
					{
						cwd: process.cwd(),
						env: { ...process.env, JWT_SECRET: '' },
					},
					(error, _stdout, stderr) => {
						resolve({
							code: error && typeof error.code === 'number' ? error.code : 0,
							stderr,
						});
					},
				);
			},
		);
		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain('JWT_SECRET');
	});

	it('rate-limit seam returns the standard 429 envelope', async () => {
		const mini = express();
		mini.use(createRateLimiter({ windowMs: 60000, max: 2, disabled: false }));
		mini.get('/', (_req, res) => res.json({ success: true, data: null }));
		await request(mini).get('/').expect(200);
		await request(mini).get('/').expect(200);
		const limited = await request(mini).get('/');
		expect(limited.status).toBe(429);
		expect(limited.body.error.code).toBe('RATE_LIMITED');
	});
});

describe('auth, users authz, revocation', () => {
	it('login rejects bad credentials and inactive accounts identically', async () => {
		const bad = await request(app)
			.post('/api/v1/auth/login')
			.send({ email: 'admin@test.local', password: 'WrongPass1!x' });
		expect(bad.status).toBe(401);
		expect(bad.body.error.code).toBe('INVALID_CREDENTIALS');

		const inactive = await request(app)
			.post('/api/v1/auth/login')
			.send({ email: 'inactive@test.local', password: STRONG });
		expect(inactive.status).toBe(401);
		expect(inactive.body.error.code).toBe('INVALID_CREDENTIALS');
	});

	it('GET /auth/me returns the DB-fresh profile with lastLoginAt', async () => {
		const res = await request(app)
			.get('/api/v1/auth/me')
			.set('Authorization', `Bearer ${modAToken}`);
		expect(res.status).toBe(200);
		const user = dataOf(res.body).user as JsonRecord;
		expect(user.email).toBe('moda@test.local');
		expect(user.role).toBe('Moderator');
		expect(user.lastLoginAt).toBeTruthy();
	});

	it('staff user management is Admin-only', async () => {
		await request(app).get('/api/v1/users').expect(401);
		await request(app)
			.post('/api/v1/users')
			.send({
				name: 'Attacker',
				email: 'attacker@test.local',
				password: STRONG,
				role: 'Admin',
			})
			.expect(401);
		await request(app)
			.get('/api/v1/admin/users')
			.set('Authorization', `Bearer ${modAToken}`)
			.expect(403);
		await request(app)
			.post('/api/v1/admin/users')
			.set('Authorization', `Bearer ${modAToken}`)
			.send({
				name: 'Sneaky',
				email: 'sneaky@test.local',
				password: STRONG,
				role: 'Admin',
			})
			.expect(403);

		const created = await request(app)
			.post('/api/v1/admin/users')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				name: 'New Mod',
				email: 'newmod@test.local',
				password: STRONG,
				role: 'Moderator',
			});
		expect(created.status).toBe(201);
		expect(created.body.success).toBe(true);
		expect(JSON.stringify(created.body)).not.toContain('password');
	});

	it('role change revokes tokens issued under the old role', async () => {
		const created = await request(app)
			.post('/api/v1/admin/users')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				name: 'Role Mod',
				email: 'rolemod@test.local',
				password: STRONG,
				role: 'Moderator',
			});
		const userId = dataOf(created.body).id as string;
		const oldToken = await login('rolemod@test.local');
		await request(app)
			.get('/api/v1/auth/me')
			.set('Authorization', `Bearer ${oldToken}`)
			.expect(200);

		await request(app)
			.patch(`/api/v1/admin/users/${userId}/role`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ role: 'Admin' })
			.expect(200);

		const after = await request(app)
			.get('/api/v1/auth/me')
			.set('Authorization', `Bearer ${oldToken}`);
		expect(after.status).toBe(401);
		expect(after.body.error.code).toBe('TOKEN_REVOKED');
	});

	it('logout and password change revoke existing tokens', async () => {
		const token1 = await login('modb@test.local');
		await request(app)
			.post('/api/v1/auth/logout')
			.set('Authorization', `Bearer ${token1}`)
			.expect(200);
		await request(app)
			.get('/api/v1/auth/me')
			.set('Authorization', `Bearer ${token1}`)
			.expect(401);

		const token2 = await login('modb@test.local');
		const changed = await request(app)
			.patch('/api/v1/auth/password')
			.set('Authorization', `Bearer ${token2}`)
			.send({ currentPassword: STRONG, newPassword: 'NewStrong1!y' });
		expect(changed.status).toBe(200);
		await request(app)
			.get('/api/v1/auth/me')
			.set('Authorization', `Bearer ${token2}`)
			.expect(401);
		const fresh = dataOf(changed.body).token as string;
		await request(app)
			.get('/api/v1/auth/me')
			.set('Authorization', `Bearer ${fresh}`)
			.expect(200);
		// Restore the shared moderator password/token for later tests.
		modBToken = await login('modb@test.local', 'NewStrong1!y');
		const restored = await request(app)
			.patch('/api/v1/auth/password')
			.set('Authorization', `Bearer ${modBToken}`)
			.send({ currentPassword: 'NewStrong1!y', newPassword: STRONG });
		modBToken = dataOf(restored.body).token as string;
	});

	it('deactivation and deletion kill live tokens', async () => {
		const created = await request(app)
			.post('/api/v1/admin/users')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				name: 'Temp Mod',
				email: 'tempmod@test.local',
				password: STRONG,
				role: 'Moderator',
			});
		const userId = dataOf(created.body).id as string;
		const token = await login('tempmod@test.local');

		await request(app)
			.patch(`/api/v1/admin/users/${userId}/active`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ isActive: false })
			.expect(200);
		await request(app)
			.get('/api/v1/auth/me')
			.set('Authorization', `Bearer ${token}`)
			.expect(401);

		await User.deleteOne({ _id: userId });
		await request(app)
			.get('/api/v1/auth/me')
			.set('Authorization', `Bearer ${token}`)
			.expect(401);
	});
});

describe('report submission, consent, caseId, token, scope', () => {
	it('consent is mandatory on the backend', async () => {
		const payload = reportPayload();
		delete payload.truthAcknowledged;
		const res = await request(app).post('/api/v1/reports').send(payload);
		expect(res.status).toBe(400);
		expect(res.body.error.code).toBe('VALIDATION_ERROR');

		const refused = await request(app)
			.post('/api/v1/reports')
			.send(reportPayload({ policyAcknowledged: false }));
		expect(refused.status).toBe(400);
	});

	it('creates a report with Bengali caseId, hashed token and consent record', async () => {
		const res = await request(app)
			.post('/api/v1/reports')
			.send(reportPayload());
		expect(res.status).toBe(201);
		const created = dataOf(res.body);
		expect(created.caseId).toMatch(/^শি-[০-৯]{4,}$/);
		expect(created.secretToken).toBeTruthy();
		expect(created.notification).toBeDefined();

		const stored = await Report.findOne({ caseId: created.caseId })
			.select('+secretTokenHash')
			.lean();
		expect(stored?.secretTokenHash).toBe(
			createHash('sha256')
				.update(created.secretToken as string)
				.digest('hex'),
		);
		expect(stored?.secretTokenHash).not.toBe(created.secretToken);
		expect((stored as unknown as JsonRecord).secretToken).toBeUndefined();
		expect(stored?.consent?.truthAcknowledged).toBe(true);
		expect(stored?.consent?.policyAcknowledged).toBe(true);
		expect(stored?.consent?.acknowledgedAt).toBeTruthy();
	});

	it('concurrent submissions get unique caseIds', async () => {
		const results = await Promise.all(
			Array.from({ length: 5 }, () =>
				request(app).post('/api/v1/reports').send(reportPayload()),
			),
		);
		const caseIds = results.map((res) => {
			expect(res.status).toBe(201);
			return dataOf(res.body).caseId as string;
		});
		expect(new Set(caseIds).size).toBe(5);
	});

	it('track never leaks moderatorNote', async () => {
		const report = await makeReport({
			moderatorNote: 'অভ্যন্তরীণ গোপন নোট',
		});
		const res = await request(app)
			.get(`/api/v1/reports/track/${encodeURIComponent(report.caseId)}`)
			.set('X-Report-Token', 'known-test-token');
		expect(res.status).toBe(200);
		expect(JSON.stringify(res.body)).not.toContain('moderatorNote');
		expect(JSON.stringify(res.body)).not.toContain('অভ্যন্তরীণ গোপন নোট');
	});

	it('moderator read scope: assigned + unassigned + published only', async () => {
		const others = await makeReport({
			assignedTo: new Types.ObjectId(modBId),
			moderatorNote: 'অন্যের নোট',
		});
		const unassigned = await makeReport({ assignedTo: undefined });
		const publishedOthers = await makeReport({
			assignedTo: new Types.ObjectId(modBId),
			status: 'published',
			publishedAt: new Date(),
			moderatorNote: 'প্রকাশিত অন্যের নোট',
		});

		const list = await request(app)
			.get('/api/v1/reports?limit=100')
			.set('Authorization', `Bearer ${modAToken}`);
		const ids = (list.body.data as JsonRecord[]).map((row) => row.id);
		expect(ids).not.toContain(others._id.toString());
		expect(ids).toContain(unassigned._id.toString());
		expect(ids).toContain(publishedOthers._id.toString());

		await request(app)
			.get(`/api/v1/reports/${others._id}`)
			.set('Authorization', `Bearer ${modAToken}`)
			.expect(404);
		await request(app)
			.get(`/api/v1/reports/case/${encodeURIComponent(others.caseId)}`)
			.set('Authorization', `Bearer ${modAToken}`)
			.expect(404);

		const unassignedDetail = await request(app)
			.get(`/api/v1/reports/${unassigned._id}`)
			.set('Authorization', `Bearer ${modAToken}`);
		expect(unassignedDetail.status).toBe(200);
		expect(dataOf(unassignedDetail.body).rawNarrative).toBeTruthy();

		const publishedDetail = await request(app)
			.get(`/api/v1/reports/${publishedOthers._id}`)
			.set('Authorization', `Bearer ${modAToken}`);
		expect(publishedDetail.status).toBe(200);
		expect(dataOf(publishedDetail.body).rawNarrative).toBeUndefined();
		expect(dataOf(publishedDetail.body).moderatorNote).toBeUndefined();
		expect(JSON.stringify(publishedDetail.body)).not.toContain(
			'secretTokenHash',
		);
		expect(JSON.stringify(publishedDetail.body)).not.toContain('consent');
	});

	it('publish blocks high-severity PII; clean publish succeeds', async () => {
		const report = await makeReport({
			assignedTo: new Types.ObjectId(modAId),
		});
		const blocked = await publishReport(report._id.toString(), modAToken, {
			publicNarrative: 'যোগাযোগের নম্বর ০১৭০০০০০০০০ সহ বিবরণ প্রকাশ করা হচ্ছে।',
		});
		expect(blocked.status).toBe(400);
		expect(blocked.body.error.code).toBe('PII_BLOCKED');
		expect(JSON.stringify(blocked.body)).not.toContain('০১৭০০০০০০০০');

		const clean = await publishReport(report._id.toString(), modAToken);
		expect(clean.status).toBe(200);
		expect(dataOf(clean.body).status).toBe('published');
	});

	it('official_record requires verified evidence', async () => {
		const report = await makeReport({
			assignedTo: new Types.ObjectId(modAId),
		});
		const blocked = await publishReport(report._id.toString(), modAToken, {
			verificationLevel: 'official_record',
		});
		expect(blocked.status).toBe(400);
		expect(blocked.body.error.code).toBe('EVIDENCE_REQUIRED');

		await Evidence.create({
			reportId: report._id,
			type: 'document',
			url: '/api/v1/evidence/x/download',
			filename: 'x.pdf',
			originalFilename: 'x.pdf',
			fileSize: 100,
			mimeType: 'application/pdf',
			verified: true,
			verifiedBy: new Types.ObjectId(modAId),
			verifiedAt: new Date(),
		});
		const ok = await publishReport(report._id.toString(), modAToken, {
			verificationLevel: 'official_record',
		});
		expect(ok.status).toBe(200);
	});

	it('state machine reaches needs_info/resolved and terminals are final', async () => {
		const report = await makeReport({
			assignedTo: new Types.ObjectId(modAId),
		});
		const needsInfo = await request(app)
			.patch(`/api/v1/reports/${report._id}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ decision: 'request_info', moderatorNote: 'আরও তথ্য দিন' });
		expect(needsInfo.status).toBe(200);
		expect(dataOf(needsInfo.body).status).toBe('needs_info');

		await request(app)
			.patch(`/api/v1/reports/${report._id}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ status: 'awaiting_redaction' })
			.expect(200);

		const published = await publishReport(report._id.toString(), modAToken);
		expect(published.status).toBe(200);

		const resolved = await request(app)
			.patch(`/api/v1/reports/${report._id}/status`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ decision: 'resolve' });
		expect(resolved.status).toBe(200);
		expect(dataOf(resolved.body).status).toBe('resolved');

		await request(app)
			.patch(`/api/v1/reports/${report._id}/status`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ status: 'under_review' })
			.expect(409);
	});

	it('redact validates length/id, preserves raw, leaks nothing', async () => {
		const report = await makeReport({
			assignedTo: new Types.ObjectId(modAId),
		});
		await request(app)
			.patch('/api/v1/reports/not-an-id/redact')
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ narrative: 'যথেষ্ট লম্বা রিডাক্ট করা বিবরণ এখানে।' })
			.expect(404);
		await request(app)
			.patch(`/api/v1/reports/${report._id}/redact`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ narrative: 'ছোট' })
			.expect(400);

		const first = await request(app)
			.patch(`/api/v1/reports/${report._id}/redact`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ narrative: 'প্রথম রিডাক্ট করা নিরাপদ বিবরণ এখানে দেওয়া হলো।' });
		expect(first.status).toBe(200);
		expect(first.body.success).toBe(true);
		expect(JSON.stringify(first.body)).not.toContain('rawNarrative');
		expect(JSON.stringify(first.body)).not.toContain('secretTokenHash');

		await request(app)
			.patch(`/api/v1/reports/${report._id}/redact`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({
				narrative: 'দ্বিতীয় রিডাক্ট করা নিরাপদ বিবরণ এখানে দেওয়া হলো।',
			})
			.expect(200);

		const stored = await Report.findById(report._id)
			.select('+rawNarrative')
			.lean();
		expect(stored?.rawNarrative).toContain('মূল বিবরণ');
	});

	it('assign validates body and rejects inactive moderators', async () => {
		const report = await makeReport({});
		await request(app)
			.post(`/api/v1/reports/${report._id}/assign`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ moderatorId: { $ne: null } })
			.expect(400);
		await request(app)
			.post(`/api/v1/reports/${report._id}/assign`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ moderatorId: inactiveModId })
			.expect(400);
		const auto = await request(app)
			.post(`/api/v1/reports/${report._id}/assign`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ moderatorId: 'auto' });
		expect(auto.status).toBe(200);
		expect((dataOf(auto.body).assignedTo as JsonRecord).id).not.toBe(
			inactiveModId,
		);
	});
});

describe('statistics, admin stats, person, institution response', () => {
	it('statistics scope=all and byAccused are Admin-only', async () => {
		await makeReport({
			status: 'received',
			accusedName: 'গোপন অভিযুক্ত',
			accusedDesignation: 'কর্মকর্তা',
			moneyAmount: 9999,
		});
		await request(app).get('/api/v1/statistics?scope=all').expect(403);
		await request(app)
			.get('/api/v1/statistics?scope=all')
			.set('Authorization', `Bearer ${modAToken}`)
			.expect(403);

		const publicStats = await request(app).get('/api/v1/statistics');
		expect(publicStats.status).toBe(200);
		expect(dataOf(publicStats.body).byAccused).toEqual([]);
		expect(JSON.stringify(publicStats.body)).not.toContain('গোপন অভিযুক্ত');

		const adminStats = await request(app)
			.get('/api/v1/statistics?scope=all')
			.set('Authorization', `Bearer ${adminToken}`);
		expect(adminStats.status).toBe(200);
		expect(
			(dataOf(adminStats.body).byAccused as JsonRecord[]).length,
		).toBeGreaterThan(0);
	});

	it('admin stats has pending key and moderator scope', async () => {
		const adminRes = await request(app)
			.get('/api/v1/admin/stats')
			.set('Authorization', `Bearer ${adminToken}`);
		expect(adminRes.status).toBe(200);
		expect(adminRes.body.success).toBe(true);
		const adminMetrics = dataOf(adminRes.body).metrics as JsonRecord[];
		expect(adminMetrics.map((m) => m.key)).toContain('pending');

		const modRes = await request(app)
			.get('/api/v1/admin/stats')
			.set('Authorization', `Bearer ${modAToken}`);
		expect(modRes.status).toBe(200);
		const modMetrics = dataOf(modRes.body).metrics as JsonRecord[];
		const adminTotal = adminMetrics.find((m) => m.key === 'total')
			?.value as number;
		const modTotal = modMetrics.find((m) => m.key === 'total')?.value as number;
		expect(modTotal).toBeLessThanOrEqual(adminTotal);
	});

	it('hidden people are Admin-only; counts match normalised names', async () => {
		const person = await Person.create({
			slug: 'hidden-person',
			name: 'লুকানো ব্যক্তি',
			designation: 'কর্মকর্তা',
			nameVisibility: 'hidden',
		});
		await makeReport({
			status: 'published',
			publishedAt: new Date(),
			accusedName: 'জনাব  লুকানো ব্যক্তি',
			accusedDesignation: 'কর্মকর্তা',
			verificationLevel: 'corroborated',
		});
		const { recomputePersonCounts } =
			await import('@/modules/people/personLink.service');
		await recomputePersonCounts(person._id);

		const publicList = await request(app).get('/api/v1/people?limit=100');
		expect(
			(publicList.body.data as JsonRecord[]).map((row) => row.slug),
		).not.toContain('hidden-person');
		const modList = await request(app)
			.get('/api/v1/people?limit=100')
			.set('Authorization', `Bearer ${modAToken}`);
		expect(
			(modList.body.data as JsonRecord[]).map((row) => row.slug),
		).not.toContain('hidden-person');
		await request(app)
			.get('/api/v1/people/hidden-person')
			.set('Authorization', `Bearer ${modAToken}`)
			.expect(404);

		const adminDetail = await request(app)
			.get('/api/v1/people/hidden-person')
			.set('Authorization', `Bearer ${adminToken}`);
		expect(adminDetail.status).toBe(200);
		expect(dataOf(adminDetail.body).reportCount).toBe(1);
		expect(dataOf(adminDetail.body).verifiedCount).toBe(1);
	});

	it('institution response: scope, contactEmail, PII and future date', async () => {
		const report = await makeReport({
			status: 'published',
			publishedAt: new Date(),
			assignedTo: new Types.ObjectId(modAId),
		});
		await request(app)
			.post(`/api/v1/reports/${report._id}/institution-responses`)
			.set('Authorization', `Bearer ${modBToken}`)
			.send({ body: 'প্রতিষ্ঠানের আনুষ্ঠানিক জবাব এখানে দেওয়া হলো।' })
			.expect(403);

		await request(app)
			.post(`/api/v1/reports/${report._id}/institution-responses`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({
				body: 'যোগাযোগ করুন ০১৭০০০০০০০০ নম্বরে, এটাই আমাদের জবাব।',
			})
			.expect(400);

		await request(app)
			.post(`/api/v1/reports/${report._id}/institution-responses`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({
				body: 'প্রতিষ্ঠানের আনুষ্ঠানিক জবাব এখানে দেওয়া হলো।',
				respondedAt: new Date(Date.now() + 86400000).toISOString(),
			})
			.expect(400);

		const created = await request(app)
			.post(`/api/v1/reports/${report._id}/institution-responses`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({
				body: 'প্রতিষ্ঠানের আনুষ্ঠানিক জবাব এখানে দেওয়া হলো।',
				responderName: 'মুখপাত্র',
				contactEmail: 'spokesperson@test.local',
				verified: true,
			});
		expect(created.status).toBe(201);
		expect(dataOf(created.body).contactEmail).toBe('spokesperson@test.local');

		const publicList = await request(app).get(
			`/api/v1/reports/${report._id}/institution-responses`,
		);
		expect(publicList.status).toBe(200);
		expect(JSON.stringify(publicList.body)).not.toContain('contactEmail');
		expect(JSON.stringify(publicList.body)).not.toContain(
			'spokesperson@test.local',
		);

		const otherModList = await request(app)
			.get(`/api/v1/reports/${report._id}/institution-responses`)
			.set('Authorization', `Bearer ${modBToken}`);
		expect(JSON.stringify(otherModList.body)).not.toContain(
			'spokesperson@test.local',
		);

		const adminList = await request(app)
			.get(`/api/v1/reports/${report._id}/institution-responses`)
			.set('Authorization', `Bearer ${adminToken}`);
		expect(JSON.stringify(adminList.body)).toContain('spokesperson@test.local');
	});
});

describe('appeal and flag scope, effect, final-state guard', () => {
	it('appeal: one active, assignment scope, upheld removes, then final', async () => {
		const report = await makeReport({
			status: 'published',
			publishedAt: new Date(),
			assignedTo: new Types.ObjectId(modAId),
		});
		const created = await request(app).post('/api/v1/appeals').send({
			caseId: report.caseId,
			reason: 'privacy_risk',
			description: 'প্রকাশিত বিবরণে ব্যক্তিগত তথ্য রয়ে গেছে, সরানো প্রয়োজন।',
			contactEmail: 'appellant@test.local',
		});
		expect(created.status).toBe(201);
		const appealId = dataOf(created.body).id as string;

		await request(app)
			.post('/api/v1/appeals')
			.send({
				caseId: report.caseId,
				reason: 'other',
				description: 'আরেকটি আপিল একই নথির জন্য জমা দেওয়া হচ্ছে।',
			})
			.expect(409);

		// DB-level: received + in_review cannot coexist either.
		await expect(
			Appeal.create({
				reportId: report._id,
				caseId: report.caseId,
				reason: 'other',
				description: 'সরাসরি দ্বিতীয় সক্রিয় আপিল তৈরির চেষ্টা করা হচ্ছে।',
				status: 'in_review',
			}),
		).rejects.toMatchObject({ code: 11000 });

		const modBList = await request(app)
			.get('/api/v1/appeals?limit=100')
			.set('Authorization', `Bearer ${modBToken}`);
		expect(
			(modBList.body.data as JsonRecord[]).map((row) => row.id),
		).not.toContain(appealId);
		await request(app)
			.get(`/api/v1/appeals/${appealId}`)
			.set('Authorization', `Bearer ${modBToken}`)
			.expect(404);
		await request(app)
			.patch(`/api/v1/appeals/${appealId}/status`)
			.set('Authorization', `Bearer ${modBToken}`)
			.send({ status: 'rejected', resolution: 'খারিজ করা হলো' })
			.expect(404);

		await request(app)
			.patch(`/api/v1/appeals/${appealId}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ status: 'in_review' })
			.expect(200);

		const upheld = await request(app)
			.patch(`/api/v1/appeals/${appealId}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({
				status: 'upheld',
				resolution: 'ব্যক্তিগত তথ্য থাকায় নথি সরানো হলো',
			});
		expect(upheld.status).toBe(200);
		const storedReport = await Report.findById(report._id).lean();
		expect(storedReport?.status).toBe('removed');

		await request(app)
			.patch(`/api/v1/appeals/${appealId}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ status: 'rejected', resolution: 'আবার বদলানোর চেষ্টা' })
			.expect(409);
	});

	it('flag: assignment scope, actioned returns to review, then final', async () => {
		const report = await makeReport({
			status: 'published',
			publishedAt: new Date(),
			assignedTo: new Types.ObjectId(modAId),
		});
		const created = await request(app).post('/api/v1/flags').send({
			reportSlug: report.caseId,
			reason: 'misinformation',
			detail: 'তথ্যে ভুল আছে বলে মনে হচ্ছে',
		});
		expect(created.status).toBe(201);
		const flagId = dataOf(created.body).id as string;

		await request(app)
			.get(`/api/v1/flags/${flagId}`)
			.set('Authorization', `Bearer ${modBToken}`)
			.expect(404);

		const actioned = await request(app)
			.patch(`/api/v1/flags/${flagId}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ status: 'actioned', reviewNotes: 'পুনঃরিডাকশন প্রয়োজন' });
		expect(actioned.status).toBe(200);
		const storedReport = await Report.findById(report._id).lean();
		expect(storedReport?.status).toBe('under_review');
		expect(storedReport?.publishedAt).toBeUndefined();

		await request(app)
			.patch(`/api/v1/flags/${flagId}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ status: 'dismissed' })
			.expect(409);
	});
});

describe('evidence auth, cap, verified clear, pagination', () => {
	const png = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		Buffer.alloc(64, 1),
	]);

	it('evidence requires staff scope or reporter token', async () => {
		const report = await makeReport({
			assignedTo: new Types.ObjectId(modAId),
		});
		await request(app)
			.get(`/api/v1/reports/${report._id}/evidence`)
			.expect(401);
		await request(app)
			.get(`/api/v1/reports/${report._id}/evidence`)
			.set('Authorization', `Bearer ${modBToken}`)
			.expect(403);
		await request(app)
			.get(`/api/v1/reports/${report._id}/evidence`)
			.set('Authorization', `Bearer ${modAToken}`)
			.expect(200);
		await request(app)
			.get(`/api/v1/reports/${report._id}/evidence`)
			.set('X-Report-Token', 'known-test-token')
			.expect(200);
	});

	it('upload, verify, unverify clears verifier, list paginates', async () => {
		const report = await makeReport({
			assignedTo: new Types.ObjectId(modAId),
		});
		const uploaded = await request(app)
			.post(`/api/v1/reports/${report._id}/evidence`)
			.set('X-Report-Token', 'known-test-token')
			.attach('file', png, {
				filename: 'proof.png',
				contentType: 'image/png',
			});
		expect(uploaded.status).toBe(201);
		const evidenceId = dataOf(uploaded.body).id as string;

		const verified = await request(app)
			.patch(`/api/v1/evidence/${evidenceId}/verify`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ verified: true });
		expect(verified.status).toBe(200);
		expect(dataOf(verified.body).verifiedBy).toBe(modAId);
		expect(dataOf(verified.body).verifiedAt).toBeTruthy();

		const unverified = await request(app)
			.patch(`/api/v1/evidence/${evidenceId}/verify`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ verified: false });
		expect(unverified.status).toBe(200);
		expect(dataOf(unverified.body).verifiedBy).toBeNull();
		expect(dataOf(unverified.body).verifiedAt).toBeNull();

		const list = await request(app)
			.get(`/api/v1/reports/${report._id}/evidence?limit=1000&page=-3`)
			.set('Authorization', `Bearer ${modAToken}`);
		expect(list.status).toBe(200);
		expect(list.body.meta.limit).toBe(100);
		expect(list.body.meta.page).toBe(1);
		expect(list.body.meta.total).toBe(1);
	});

	it('per-report evidence cap is enforced', async () => {
		const report = await makeReport({
			assignedTo: new Types.ObjectId(modAId),
		});
		await Evidence.insertMany(
			Array.from({ length: 20 }, (_unused, index) => ({
				reportId: report._id,
				type: 'document',
				url: `/api/v1/evidence/cap-${index}/download`,
				filename: `cap-${index}.pdf`,
				originalFilename: `cap-${index}.pdf`,
				fileSize: 10,
				mimeType: 'application/pdf',
			})),
		);
		const res = await request(app)
			.post(`/api/v1/reports/${report._id}/evidence`)
			.set('X-Report-Token', 'known-test-token')
			.attach('file', png, {
				filename: 'one-too-many.png',
				contentType: 'image/png',
			});
		expect(res.status).toBe(409);
		expect(res.body.error.code).toBe('EVIDENCE_LIMIT_REACHED');
	});
});

describe('candidates auth and query hardening', () => {
	it('candidates are Admin-only', async () => {
		await request(app).get('/api/v1/institutions/candidates').expect(401);
		await request(app)
			.get('/api/v1/institutions/candidates')
			.set('Authorization', `Bearer ${modAToken}`)
			.expect(403);
		await request(app)
			.get('/api/v1/people/candidates')
			.set('Authorization', `Bearer ${modAToken}`)
			.expect(403);
		const adminRes = await request(app)
			.get('/api/v1/institutions/candidates')
			.set('Authorization', `Bearer ${adminToken}`);
		expect(adminRes.status).toBe(200);
		expect(adminRes.body.success).toBe(true);
		expect(Array.isArray(adminRes.body.data)).toBe(true);
	});

	it('object injection is ignored and pagination is bounded everywhere', async () => {
		const institutions = await request(app).get(
			'/api/v1/institutions?category%5B%24ne%5D=x&limit=100000&page=-5',
		);
		expect(institutions.status).toBe(200);
		expect(institutions.body.meta.limit).toBe(100);
		expect(institutions.body.meta.page).toBe(1);

		const reports = await request(app).get(
			'/api/v1/reports?status%5B%24ne%5D=published&search=%28&limit=9999',
		);
		expect(reports.status).toBe(200);
		expect(reports.body.meta.limit).toBe(100);
		for (const row of reports.body.data as JsonRecord[]) {
			expect(row.status).toBe('published');
		}

		const appeals = await request(app)
			.get('/api/v1/appeals?limit=9999&search=%5B')
			.set('Authorization', `Bearer ${adminToken}`);
		expect(appeals.status).toBe(200);
		expect(appeals.body.meta.limit).toBe(100);
	});
});

describe('phase 4 contract regressions', () => {
	it('publish requires piiAttested and records the attestation in audit', async () => {
		const report = await makeReport();
		const without = await publishReport(report._id.toString(), adminToken, {
			piiAttested: false,
		});
		expect(without.status).toBe(400);
		expect(without.body.error.code).toBe('PII_ATTESTATION_REQUIRED');

		const withAttestation = await publishReport(
			report._id.toString(),
			adminToken,
		);
		expect(withAttestation.status).toBe(200);
		const audit = await AuditLog.findOne({
			action: 'report:moderate:publish',
			targetId: report._id.toString(),
		}).sort({ createdAt: -1 });
		const attestation = (audit?.details as JsonRecord)
			.piiAttestation as JsonRecord;
		expect(attestation.attested).toBe(true);
		expect(attestation.attestedBy).toBeTruthy();
		expect(attestation.attestedAt).toBeTruthy();
	});

	it('admin PII override still requires attestation; moderator cannot override', async () => {
		const report = await makeReport({ assignedTo: new Types.ObjectId(modAId) });
		const piiNarrative =
			'যোগাযোগের মোবাইল নম্বর 01712345678 প্রকাশ্য বিবরণে রয়ে গেছে, যা ব্যক্তিগত তথ্য।';
		const modAttempt = await publishReport(report._id.toString(), modAToken, {
			publicNarrative: piiNarrative,
			piiOverrideReason: 'জনস্বার্থে প্রকাশ প্রয়োজন বলে মনে করি',
		});
		expect(modAttempt.status).toBe(400);
		expect(modAttempt.body.error.code).toBe('PII_BLOCKED');

		const adminNoAttest = await publishReport(
			report._id.toString(),
			adminToken,
			{
				publicNarrative: piiNarrative,
				piiOverrideReason: 'জনস্বার্থে প্রকাশ প্রয়োজন বলে মনে করি',
				piiAttested: false,
			},
		);
		expect(adminNoAttest.status).toBe(400);
		expect(adminNoAttest.body.error.code).toBe('PII_ATTESTATION_REQUIRED');

		const adminOk = await publishReport(report._id.toString(), adminToken, {
			publicNarrative: piiNarrative,
			piiOverrideReason: 'জনস্বার্থে প্রকাশ প্রয়োজন বলে মনে করি',
		});
		expect(adminOk.status).toBe(200);
	});

	it('redact accepts redactionNotes from the frontend form', async () => {
		const report = await makeReport();
		const res = await request(app)
			.patch(`/api/v1/reports/${report._id.toString()}/redact`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				narrative: 'রিডাক্ট করা নিরাপদ বিবরণ এখানে দেওয়া হয়েছে।',
				redactionNotes: 'নাম ও নম্বর সরানো হয়েছে',
			});
		expect(res.status).toBe(200);
		const stored = await Report.findById(report._id);
		expect(stored?.redactionNotes).toBe('নাম ও নম্বর সরানো হয়েছে');
	});

	it('flag stores contactEmail privately and accepts resolution on decision', async () => {
		const report = await makeReport({ status: 'published' });
		const created = await request(app).post('/api/v1/flags').send({
			reportSlug: report.caseId,
			reason: 'misinformation',
			detail: 'তথ্যটি সঠিক নয় বলে মনে হচ্ছে, যাচাই করুন।',
			contactEmail: 'Flagger@Test.local',
		});
		expect(created.status).toBe(201);
		expect(created.body.data.contactEmail).toBeUndefined();

		const list = await request(app)
			.get('/api/v1/flags?limit=100')
			.set('Authorization', `Bearer ${adminToken}`);
		const row = (list.body.data as JsonRecord[]).find(
			(item) => item.id === created.body.data.id,
		);
		expect(row?.contactEmail).toBe('flagger@test.local');

		const decided = await request(app)
			.patch(`/api/v1/flags/${created.body.data.id}/status`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				status: 'dismissed',
				resolution: 'যাচাই শেষে ভিত্তি পাওয়া যায়নি',
			});
		expect(decided.status).toBe(200);
		expect(decided.body.data.reviewNotes).toBe(
			'যাচাই শেষে ভিত্তি পাওয়া যায়নি',
		);
	});

	it('institution registry accepts the frontend payload and archive hides it publicly', async () => {
		const created = await request(app)
			.post('/api/v1/institutions')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				nameBn: 'শিবচর পৌরসভা কার্যালয়',
				category: 'municipality',
				type: 'government',
				officeLevel: 'upazila',
				area: 'shibchar-sadar',
			});
		expect(created.status).toBe(201);
		const slug = created.body.data.slug as string;
		expect(slug).toBeTruthy();
		expect(created.body.data.officeLevel).toBe('upazila');

		const archived = await request(app)
			.patch(`/api/v1/institutions/${slug}`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ status: 'archived' });
		expect(archived.status).toBe(200);
		expect(archived.body.data.status).toBe('archived');
		// Partial update must not reset other fields to defaults.
		expect(archived.body.data.category).toBe('municipality');

		const publicList = await request(app).get('/api/v1/institutions?limit=100');
		expect(
			(publicList.body.data as JsonRecord[]).some((item) => item.slug === slug),
		).toBe(false);
		const publicDetail = await request(app).get(`/api/v1/institutions/${slug}`);
		expect(publicDetail.status).toBe(404);
		const adminList = await request(app)
			.get('/api/v1/institutions?status=all&limit=100')
			.set('Authorization', `Bearer ${adminToken}`);
		expect(
			(adminList.body.data as JsonRecord[]).some((item) => item.slug === slug),
		).toBe(true);
	});

	it('person registry accepts fullName and frontend visibility vocabulary', async () => {
		const created = await request(app)
			.post('/api/v1/people')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				fullName: 'পরীক্ষামূলক কর্মকর্তা',
				designation: 'সহকারী কর্মকর্তা',
				nameVisibility: 'hidden',
			});
		expect(created.status).toBe(201);
		expect(created.body.data.name).toBe('পরীক্ষামূলক কর্মকর্তা');
		const slug = created.body.data.slug as string;
		expect(slug).toBeTruthy();

		const approved = await request(app)
			.patch(`/api/v1/people/${slug}/visibility`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ nameVisibility: 'approved', visibility: 'approved' });
		expect(approved.status).toBe(200);
		expect(approved.body.data.nameVisibility).toBe('published');

		const official = await request(app)
			.patch(`/api/v1/people/${slug}/visibility`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				nameVisibility: 'official_record',
				visibility: 'official_record',
			});
		expect(official.status).toBe(200);
		expect(official.body.data.nameVisibility).toBe('redacted');
	});

	it('evidence visibility gates public download', async () => {
		const report = await makeReport({ status: 'published' });
		const evidence = await Evidence.create({
			reportId: report._id,
			type: 'image',
			filename: 'proof.png',
			originalFilename: 'proof.png',
			mimeType: 'image/png',
			fileSize: 10,
			url: 'local://proof.png',
			storageKey: 'proof.png',
			verified: false,
		});
		const id = evidence._id.toString();

		const unverifiedPublic = await request(app)
			.patch(`/api/v1/evidence/${id}/verify`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ verified: false, visibility: 'redacted_public' });
		expect(unverifiedPublic.status).toBe(400);

		const verified = await request(app)
			.patch(`/api/v1/evidence/${id}/verify`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ verified: true, visibility: 'private' });
		expect(verified.status).toBe(200);
		expect(verified.body.data.visibility).toBe('private');
		const privateDownload = await request(app).get(
			`/api/v1/evidence/${id}/download`,
		);
		expect([401, 403, 404]).toContain(privateDownload.status);

		const madePublic = await request(app)
			.patch(`/api/v1/evidence/${id}/verify`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ verified: true, visibility: 'redacted_public' });
		expect(madePublic.status).toBe(200);

		const detail = await request(app).get(
			`/api/v1/reports/${report._id.toString()}`,
		);
		expect(detail.status).toBe(200);
		const publicEvidence = detail.body.data.evidence as JsonRecord[];
		expect(publicEvidence).toHaveLength(1);
		expect(publicEvidence[0].publicPath).toBe(`/api/evidence/${id}/download`);
		expect(publicEvidence[0].originalName).toBeUndefined();
	});

	it('institution response accepts institutionSlug and institutionName', async () => {
		const report = await makeReport({ status: 'published' });
		const institution = await Institution.create({
			slug: 'response-test-office',
			nameBn: 'জবাব পরীক্ষা কার্যালয়',
			category: 'other',
			type: 'government',
			area: 'unknown',
		});
		const created = await request(app)
			.post(`/api/v1/reports/${report._id.toString()}/institution-responses`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				body: 'প্রতিষ্ঠানের পক্ষ থেকে আনুষ্ঠানিক জবাব এখানে দেওয়া হলো।',
				institutionSlug: institution.slug,
				institutionName: institution.nameBn,
				verified: true,
			});
		expect(created.status).toBe(201);
	});

	it('statistics accepts every frontend period', async () => {
		for (const period of ['today', '7d', '30d', '90d', 'year', '1y']) {
			const res = await request(app).get(`/api/v1/statistics?period=${period}`);
			expect(res.status).toBe(200);
		}
		const invalid = await request(app).get('/api/v1/statistics?period=forever');
		expect(invalid.status).toBe(400);
	});

	it('case ID variants resolve and appeal does not probe unpublished reports', async () => {
		const report = await makeReport({ status: 'published' });
		const digits = report.caseId.replace(/[^০-৯]/g, '');
		const latin = digits.replace(/[০-৯]/g, (d) =>
			String('০১২৩৪৫৬৭৮৯'.indexOf(d)),
		);
		for (const variant of [
			report.caseId,
			`SG-2026-${latin}`,
			`SHI-${latin}`,
			latin,
		]) {
			const detail = await request(app).get(
				`/api/v1/reports/case/${encodeURIComponent(variant)}`,
			);
			expect(detail.status).toBe(200);
		}

		const unpublished = await makeReport({ status: 'received' });
		const probe = await request(app).post('/api/v1/appeals').send({
			caseId: unpublished.caseId,
			reason: 'incorrect_info',
			description: 'আপিলের কারণ এখানে বিস্তারিতভাবে লেখা হয়েছে।',
		});
		expect(probe.status).toBe(404);
		const missing = await request(app).post('/api/v1/appeals').send({
			caseId: 'শি-৯৯৯৯',
			reason: 'incorrect_info',
			description: 'আপিলের কারণ এখানে বিস্তারিতভাবে লেখা হয়েছে।',
		});
		expect(missing.status).toBe(404);
		expect(probe.body.error.code).toBe(missing.body.error.code);
	});
});

describe('modular restructure + contract fixes (areas, search params, M1-M4)', () => {
	it('GET /statistics/areas aggregates ALL published reports by area, with period', async () => {
		const area = 'contract-area-x';
		await makeReport({
			status: 'published',
			area,
			category: 'bribery',
			publishedAt: new Date(),
		});
		await makeReport({
			status: 'published',
			area,
			category: 'bribery',
			publishedAt: new Date(),
		});
		await makeReport({
			status: 'published',
			area,
			category: 'fraud',
			publishedAt: new Date(),
		});
		await makeReport({
			status: 'published',
			area,
			category: 'fraud',
			publishedAt: new Date(Date.now() - 2 * 365 * 24 * 60 * 60 * 1000),
		});
		await makeReport({ status: 'received', area, category: 'bribery' });

		const res = await request(app).get('/api/v1/statistics/areas');
		expect(res.status).toBe(200);
		const data = dataOf(res.body as JsonRecord);
		expect(typeof data.total).toBe('number');
		const areas = data.areas as Array<JsonRecord>;
		const entry = areas.find((a) => a.area === area);
		expect(entry).toBeDefined();
		expect(entry!.total).toBe(4);
		expect((entry!.byCategory as JsonRecord).bribery).toBe(2);
		expect((entry!.byCategory as JsonRecord).fraud).toBe(2);
		expect((entry!.byStatus as JsonRecord).published).toBe(4);
		// Sorted by total descending.
		const totals = areas.map((a) => a.total as number);
		expect(totals).toEqual([...totals].sort((x, y) => y - x));

		const recent = await request(app).get('/api/v1/statistics/areas?period=7d');
		expect(recent.status).toBe(200);
		const recentEntry = (
			dataOf(recent.body as JsonRecord).areas as Array<JsonRecord>
		).find((a) => a.area === area);
		expect(recentEntry!.total).toBe(3);

		const bad = await request(app).get('/api/v1/statistics/areas?period=nope');
		expect(bad.status).toBe(400);
	});

	it('M1: appeals/flags honour multi-value status and reason filters', async () => {
		const marker = 'contract-m1';
		for (const status of ['received', 'in_review', 'upheld']) {
			const report = await makeReport({
				status: 'published',
				publishedAt: new Date(),
			});
			await Appeal.create({
				reportId: report._id,
				caseId: report.caseId,
				reason: 'incorrect_info',
				description: `${marker} appeal description text`,
				status,
			});
		}
		const badge = await request(app)
			.get(
				`/api/v1/appeals?status=received&status=in_review&search=${marker}&limit=1`,
			)
			.set('Authorization', `Bearer ${adminToken}`);
		expect(badge.status).toBe(200);
		expect((badge.body.meta as JsonRecord).total).toBe(2);

		const comma = await request(app)
			.get(`/api/v1/appeals?status=received,upheld&search=${marker}`)
			.set('Authorization', `Bearer ${adminToken}`);
		expect((comma.body.meta as JsonRecord).total).toBe(2);

		const single = await request(app)
			.get(`/api/v1/appeals?status=upheld&search=${marker}`)
			.set('Authorization', `Bearer ${adminToken}`);
		expect((single.body.meta as JsonRecord).total).toBe(1);

		for (const [status, reason] of [
			['open', 'privacy_leak'],
			['reviewed', 'misinformation'],
			['dismissed', 'other'],
		] as const) {
			const report = await makeReport({
				status: 'published',
				publishedAt: new Date(),
			});
			await Flag.create({
				reportId: report._id,
				caseId: report.caseId,
				reason,
				details: `${marker} flag details`,
				status,
			});
		}
		const flags = await request(app)
			.get(`/api/v1/flags?status=open&status=reviewed&search=${marker}`)
			.set('Authorization', `Bearer ${adminToken}`);
		expect((flags.body.meta as JsonRecord).total).toBe(2);
		const flagReasons = await request(app)
			.get(`/api/v1/flags?reason=privacy_leak,other&search=${marker}`)
			.set('Authorization', `Bearer ${adminToken}`);
		expect((flagReasons.body.meta as JsonRecord).total).toBe(2);
	});

	it('M2: reports list honours institution slug/id filter', async () => {
		const institution = await Institution.create({
			slug: 'contract-inst-x',
			nameBn: 'কন্ট্রাক্ট প্রতিষ্ঠান এক্স',
			category: 'local_government',
			type: 'upazila',
			area: 'contract-area-x',
		});
		await makeReport({
			status: 'published',
			publishedAt: new Date(),
			institutionId: institution._id,
			institutionName: 'অন্য নাম',
		});
		await makeReport({
			status: 'published',
			publishedAt: new Date(),
			institutionName: 'কন্ট্রাক্ট প্রতিষ্ঠান এক্স',
		});
		await makeReport({
			status: 'published',
			publishedAt: new Date(),
			institutionName: 'সম্পূর্ণ আলাদা প্রতিষ্ঠান',
		});

		const bySlug = await request(app).get(
			'/api/v1/reports?institution=contract-inst-x',
		);
		expect(bySlug.status).toBe(200);
		expect((bySlug.body.meta as JsonRecord).total).toBe(2);

		const byId = await request(app).get(
			`/api/v1/reports?institutionId=${institution._id.toString()}`,
		);
		expect((byId.body.meta as JsonRecord).total).toBe(2);
	});

	it('M4: reports sort=most_evidence ranks by evidence count', async () => {
		const area = 'contract-sort-area';
		const few = await makeReport({
			status: 'published',
			publishedAt: new Date(),
			area,
		});
		const many = await makeReport({
			status: 'published',
			publishedAt: new Date(),
			area,
		});
		const evidenceDoc = (reportId: unknown, n: number) => ({
			reportId,
			type: 'image',
			url: `/api/evidence/contract-${n}/download`,
			filename: `contract-${n}.jpg`,
			originalFilename: `contract-${n}.jpg`,
			fileSize: 1024,
			mimeType: 'image/jpeg',
		});
		await Evidence.create(evidenceDoc(few._id, 1));
		await Evidence.create([
			evidenceDoc(many._id, 2),
			evidenceDoc(many._id, 3),
			evidenceDoc(many._id, 4),
		]);

		const res = await request(app).get(
			`/api/v1/reports?area=${area}&sort=most_evidence`,
		);
		expect(res.status).toBe(200);
		const rows = res.body.data as Array<JsonRecord>;
		expect(rows).toHaveLength(2);
		expect(rows[0].caseId).toBe(many.caseId);
		expect(rows[1].caseId).toBe(few.caseId);
	});

	it('M3: institutions list honours group filter', async () => {
		const area = 'contract-group-area';
		await Institution.create([
			{
				slug: 'contract-health-x',
				nameBn: 'স্বাস্থ্য কেন্দ্র এক্স',
				category: 'health',
				type: 'hospital',
				area,
			},
			{
				slug: 'contract-union-x',
				nameBn: 'ইউনিয়ন পরিষদ এক্স',
				category: 'local_government',
				type: 'union_parishad',
				area,
			},
			{
				slug: 'contract-school-x',
				nameBn: 'বিদ্যালয় এক্স',
				category: 'education',
				type: 'school',
				area,
			},
			{
				slug: 'contract-other-x',
				nameBn: 'অন্য প্রতিষ্ঠান এক্স',
				category: 'other',
				type: 'other',
				area,
			},
		]);
		const slugsFor = async (group: string) => {
			const res = await request(app).get(
				`/api/v1/institutions?area=${area}&group=${group}`,
			);
			expect(res.status).toBe(200);
			return (res.body.data as Array<JsonRecord>).map((i) => i.slug);
		};
		expect(await slugsFor('healthcare')).toEqual(['contract-health-x']);
		expect(await slugsFor('union_parishad')).toEqual(['contract-union-x']);
		expect(await slugsFor('government_office')).toEqual(['contract-union-x']);
		expect(await slugsFor('education')).toEqual(['contract-school-x']);
		expect(await slugsFor('other')).toEqual(['contract-other-x']);
	});

	it('users/audit/people search and filter params work', async () => {
		const adminUsers = await request(app)
			.get('/api/v1/admin/users?search=admin@test')
			.set('Authorization', `Bearer ${adminToken}`);
		expect(adminUsers.status).toBe(200);
		expect((adminUsers.body.meta as JsonRecord).total).toBeGreaterThanOrEqual(
			1,
		);
		for (const user of adminUsers.body.data as Array<JsonRecord>) {
			expect(String(user.email)).toContain('admin@test');
		}

		const users = await request(app)
			.get('/api/v1/users?role=Moderator&search=test.local')
			.set('Authorization', `Bearer ${adminToken}`);
		expect(users.status).toBe(200);
		expect((users.body.meta as JsonRecord).total).toBeGreaterThanOrEqual(1);
		for (const user of users.body.data as Array<JsonRecord>) {
			expect(user.role).toBe('Moderator');
		}

		const admin = await User.findOne({ email: 'admin@test.local' })
			.select('_id')
			.lean();
		await AuditLog.create([
			{
				userId: admin!._id,
				action: 'contract:test_action',
				targetType: 'report',
				targetId: 'contract-target-new',
			},
			{
				userId: admin!._id,
				action: 'contract:test_action',
				targetType: 'report',
				targetId: 'contract-target-old',
				createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
			},
		]);
		const auditSearch = await request(app)
			.get('/api/v1/admin/audit-logs?search=contract:test_action')
			.set('Authorization', `Bearer ${adminToken}`);
		expect((auditSearch.body.meta as JsonRecord).total).toBe(2);
		const from = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
		const auditFrom = await request(app)
			.get(
				`/api/v1/admin/audit-logs?search=contract:test_action&from=${encodeURIComponent(from)}`,
			)
			.set('Authorization', `Bearer ${adminToken}`);
		expect((auditFrom.body.meta as JsonRecord).total).toBe(1);
		const to = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
		const auditTo = await request(app)
			.get(
				`/api/v1/admin/audit-logs?search=contract:test_action&to=${encodeURIComponent(to)}`,
			)
			.set('Authorization', `Bearer ${adminToken}`);
		expect((auditTo.body.meta as JsonRecord).total).toBe(1);

		await Person.create({
			slug: 'contract-person-x',
			name: 'কন্ট্রাক্ট ব্যক্তি এক্স',
			nameVisibility: 'published',
		});
		const people = await request(app).get(
			`/api/v1/people?search=${encodeURIComponent('কন্ট্রাক্ট ব্যক্তি')}&page=1&limit=5`,
		);
		expect(people.status).toBe(200);
		expect((people.body.meta as JsonRecord).total).toBe(1);
	});
});

describe('database outage behaviour', () => {
	it('readiness fails while liveness stays up when DB is down', async () => {
		await mongoose.disconnect();
		try {
			const live = await request(app).get('/api/v1/health/live');
			expect(live.status).toBe(200);

			const ready = await request(app).get('/api/v1/health/ready');
			expect(ready.status).toBe(503);
			expect(dataOf(ready.body).status).toBe('unhealthy');

			const health = await request(app).get('/api/v1/health');
			expect(health.status).toBe(503);
		} finally {
			await mongoose.connect(mongo.getUri());
		}
	});
});
