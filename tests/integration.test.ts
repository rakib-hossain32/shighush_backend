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
			.send({
				decision: 'request_info',
				moderatorNote: 'অভ্যন্তরীণ: আরও তথ্য দিন',
				reporterMessage: 'অনুগ্রহ করে ঘটনার তারিখ ও রসিদের ছবি দিন।',
			});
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

		// Moderator removal bypass is closed: report:remove is Admin-only,
		// even with an explicit reportAction on an upheld appeal.
		const modRemove = await request(app)
			.patch(`/api/v1/appeals/${appealId}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({
				status: 'upheld',
				resolution: 'ব্যক্তিগত তথ্য থাকায় নথি সরানো হলো',
				reportAction: 'remove',
			});
		expect(modRemove.status).toBe(403);
		expect(modRemove.body.error.code).toBe('REPORT_REMOVE_FORBIDDEN');
		expect((await Report.findById(report._id).lean())?.status).toBe(
			'published',
		);
		expect((await Appeal.findById(appealId).lean())?.status).toBe(
			'in_review',
		);

		const upheld = await request(app)
			.patch(`/api/v1/appeals/${appealId}/status`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				status: 'upheld',
				resolution: 'ব্যক্তিগত তথ্য থাকায় নথি সরানো হলো',
				// Explicit choice — uphold never removes silently.
				reportAction: 'remove',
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

		// No silent default: actioned without reportAction is rejected
		// and the report stays published (parity with appeals).
		const silent = await request(app)
			.patch(`/api/v1/flags/${flagId}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ status: 'actioned', reviewNotes: 'পুনঃরিডাকশন প্রয়োজন' });
		expect(silent.status).toBe(400);
		expect(silent.body.error.code).toBe('REPORT_ACTION_REQUIRED');
		expect((await Report.findById(report._id).lean())?.status).toBe(
			'published',
		);

		// Moderator may redact_review (privacy takedown into the queue)
		// but not remove.
		const modRemove = await request(app)
			.patch(`/api/v1/flags/${flagId}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ status: 'actioned', reportAction: 'remove' });
		expect(modRemove.status).toBe(403);
		expect(modRemove.body.error.code).toBe('REPORT_REMOVE_FORBIDDEN');

		const detail = await request(app)
			.get(`/api/v1/flags/${flagId}`)
			.set('Authorization', `Bearer ${modAToken}`);
		expect(dataOf(detail.body).canRemoveReport).toBe(false);
		expect(dataOf(detail.body).reportActionOptions).toEqual([
			'redact_review',
			'none',
		]);
		expect(dataOf(detail.body).suggestedReportAction).toBe(
			'redact_review',
		);
		expect(dataOf(detail.body).reportStatus).toBe('published');

		const actioned = await request(app)
			.patch(`/api/v1/flags/${flagId}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({
				status: 'actioned',
				reviewNotes: 'পুনঃরিডাকশন প্রয়োজন',
				reportAction: 'redact_review',
			});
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

		// Publish safety is server-enforced: no attestation → 400,
		// attestation without a supporting published report → 409.
		const unattested = await request(app)
			.patch(`/api/v1/people/${slug}/visibility`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ nameVisibility: 'approved', visibility: 'approved' });
		expect(unattested.status).toBe(400);
		expect(unattested.body.error.code).toBe(
			'PERSON_PUBLISH_ATTESTATION_REQUIRED',
		);
		const belowThreshold = await request(app)
			.patch(`/api/v1/people/${slug}/visibility`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ nameVisibility: 'approved', publishAttested: true });
		expect(belowThreshold.status).toBe(409);
		expect(belowThreshold.body.error.code).toBe(
			'PERSON_PUBLISH_THRESHOLD_NOT_MET',
		);
		await request(app).get(`/api/v1/people/${slug}`).expect(404);

		await makeReport({
			status: 'published',
			publishedAt: new Date(),
			accusedName: 'পরীক্ষামূলক কর্মকর্তা',
			accusedDesignation: 'সহকারী কর্মকর্তা',
			verificationLevel: 'corroborated',
		});
		const approved = await request(app)
			.patch(`/api/v1/people/${slug}/visibility`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				nameVisibility: 'approved',
				visibility: 'approved',
				publishAttested: true,
				attestationNote: 'যাচাই ও আপিলের সুযোগ পরীক্ষা সম্পন্ন',
			});
		expect(approved.status).toBe(200);
		expect(approved.body.data.nameVisibility).toBe('published');
		expect(approved.body.data.isPublicName).toBe(true);
		expect(
			(approved.body.data.publishSafety as JsonRecord).approvedAt,
		).toBeTruthy();

		const official = await request(app)
			.patch(`/api/v1/people/${slug}/visibility`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				nameVisibility: 'official_record',
				visibility: 'official_record',
				publishAttested: true,
			});
		expect(official.status).toBe(200);
		// official_record means "name published on official-record basis" —
		// it must NOT be stored as the non-public 'redacted'.
		expect(official.body.data.nameVisibility).toBe('official_record');
		const publicOfficial = await request(app).get(`/api/v1/people/${slug}`);
		expect(publicOfficial.status).toBe(200);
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

		// The stored file does not exist, so no metadata-stripped
		// derivative can be created: marking public must refuse
		// honestly instead of flagging the (missing) original.
		const madePublic = await request(app)
			.patch(`/api/v1/evidence/${id}/verify`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ verified: true, visibility: 'redacted_public' });
		expect(madePublic.status).toBe(422);
		expect(madePublic.body.error.code).toBe('REDACTED_COPY_FAILED');

		const detail = await request(app).get(
			`/api/v1/reports/${report._id.toString()}`,
		);
		expect(detail.status).toBe(200);
		const publicEvidence = detail.body.data.evidence as JsonRecord[];
		expect(publicEvidence).toHaveLength(0);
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
		// Non-canonical areas are bucketed honestly as `unknown`
		// (never silently dropped), with raw stored values listed.
		const entry = areas.find((a) => a.area === 'unknown');
		expect(entry).toBeDefined();
		expect(entry!.isCanonical).toBe(false);
		const raw = (entry!.rawAreas as Array<JsonRecord>).find(
			(row) => row.area === area,
		);
		expect(raw!.count).toBe(4);
		expect((entry!.byCategory as JsonRecord).bribery).toBeGreaterThanOrEqual(2);
		expect((entry!.byStatus as JsonRecord).published).toBeGreaterThanOrEqual(4);
		// All 19 canonical areas present (zero-filled) and rows reconcile.
		expect(areas.filter((a) => a.isCanonical === true)).toHaveLength(19);
		const totals = areas.map((a) => a.total as number);
		expect(totals.reduce((sum, value) => sum + value, 0)).toBe(data.total);
		expect(
			(data.canonicalTotal as number) + (data.unknownTotal as number),
		).toBe(data.total);
		// Sorted by total descending.
		expect(totals).toEqual([...totals].sort((x, y) => y - x));

		const recent = await request(app).get('/api/v1/statistics/areas?period=7d');
		expect(recent.status).toBe(200);
		const recentEntry = (
			dataOf(recent.body as JsonRecord).areas as Array<JsonRecord>
		).find((a) => a.area === 'unknown');
		const recentRaw = (recentEntry!.rawAreas as Array<JsonRecord>).find(
			(row) => row.area === area,
		);
		expect(recentRaw!.count).toBe(3);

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

describe('P0 security: accused identity, evidence derivative, people visibility', () => {
	const ACCUSED = 'গোপননাম পরীক্ষা ব্যক্তি';
	const DESIGNATION = 'গোপন পদবি পরীক্ষা';

	it('accused name/designation/service/reference absent from every public payload', async () => {
		const report = await makeReport({
			status: 'published',
			publishedAt: new Date(),
			area: 'p0-accused-area',
			accusedName: ACCUSED,
			accusedDesignation: DESIGNATION,
			serviceName: 'গোপন সেবা পরীক্ষা',
			referenceNumber: 'REF-SECRET-123',
		});

		const list = await request(app).get(
			'/api/v1/reports?area=p0-accused-area&limit=10',
		);
		expect(list.status).toBe(200);
		const rows = list.body.data as JsonRecord[];
		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) {
			expect(row).not.toHaveProperty('accusedName');
			expect(row).not.toHaveProperty('accusedDesignation');
			expect(row).not.toHaveProperty('serviceName');
			expect(row).not.toHaveProperty('referenceNumber');
			expect(row).not.toHaveProperty('accused');
		}
		expect(JSON.stringify(list.body)).not.toContain(ACCUSED);
		expect(JSON.stringify(list.body)).not.toContain(DESIGNATION);
		expect(JSON.stringify(list.body)).not.toContain('REF-SECRET-123');

		const detail = await request(app).get(
			`/api/v1/reports/${report._id.toString()}`,
		);
		expect(detail.status).toBe(200);
		expect(dataOf(detail.body)).not.toHaveProperty('accusedName');
		expect(dataOf(detail.body)).not.toHaveProperty('accusedDesignation');
		expect(JSON.stringify(detail.body)).not.toContain(ACCUSED);
		expect(JSON.stringify(detail.body)).not.toContain(DESIGNATION);

		const byCase = await request(app).get(
			`/api/v1/reports/case/${encodeURIComponent(report.caseId)}`,
		);
		expect(byCase.status).toBe(200);
		expect(JSON.stringify(byCase.body)).not.toContain(ACCUSED);

		// Statistics: public and Moderator views carry no accused identity.
		for (const token of [undefined, modAToken]) {
			const stats = token
				? await request(app)
						.get('/api/v1/statistics')
						.set('Authorization', `Bearer ${token}`)
				: await request(app).get('/api/v1/statistics');
			expect(stats.status).toBe(200);
			expect(dataOf(stats.body).byAccused).toEqual([]);
			expect(JSON.stringify(stats.body)).not.toContain(ACCUSED);
			expect(JSON.stringify(stats.body)).not.toContain(DESIGNATION);
		}
		const areas = await request(app).get('/api/v1/statistics/areas');
		expect(JSON.stringify(areas.body)).not.toContain(ACCUSED);

		// Staff internal view is unchanged: Admin still sees the fields.
		const adminDetail = await request(app)
			.get(`/api/v1/reports/${report._id.toString()}`)
			.set('Authorization', `Bearer ${adminToken}`);
		expect(adminDetail.status).toBe(200);
		expect(dataOf(adminDetail.body).accusedName).toBe(ACCUSED);
		expect(dataOf(adminDetail.body).accusedDesignation).toBe(DESIGNATION);
	});

	it('public evidence download serves only the EXIF-stripped derivative', async () => {
		const report = await makeReport({
			status: 'published',
			publishedAt: new Date(),
		});
		const segment = (marker: number, payload: Buffer) => {
			const header = Buffer.alloc(4);
			header[0] = 0xff;
			header[1] = marker;
			header.writeUInt16BE(payload.length + 2, 2);
			return Buffer.concat([header, payload]);
		};
		const jpeg = Buffer.concat([
			Buffer.from([0xff, 0xd8]),
			segment(0xe1, Buffer.from('Exif\0\0GPS-SECRET-MARKER', 'latin1')),
			segment(0xe0, Buffer.from('JFIF\0', 'latin1')),
			segment(0xda, Buffer.from([0x01, 0x01, 0x00])),
			Buffer.from([0x11, 0x22, 0xff, 0xd9]),
		]);
		const uploaded = await request(app)
			.post(`/api/v1/reports/${report._id}/evidence`)
			.set('X-Report-Token', 'known-test-token')
			.attach('file', jpeg, {
				filename: 'photo.jpg',
				contentType: 'image/jpeg',
			});
		expect(uploaded.status).toBe(201);
		const evidenceId = dataOf(uploaded.body).id as string;
		expect(dataOf(uploaded.body).hasRedactedCopy).toBe(false);

		// Private: public download refused.
		await request(app)
			.get(`/api/v1/evidence/${evidenceId}/download`)
			.expect(401);

		const madePublic = await request(app)
			.patch(`/api/v1/evidence/${evidenceId}/verify`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ verified: true, visibility: 'redacted_public' });
		expect(madePublic.status).toBe(200);
		expect(dataOf(madePublic.body).hasRedactedCopy).toBe(true);

		// Public download: derivative only — no EXIF marker, not original.
		const publicDownload = await request(app)
			.get(`/api/v1/evidence/${evidenceId}/download`)
			.buffer(true)
			.parse((res, callback) => {
				const chunks: Buffer[] = [];
				res.on('data', (chunk: Buffer) => chunks.push(chunk));
				res.on('end', () => callback(null, Buffer.concat(chunks)));
			});
		expect(publicDownload.status).toBe(200);
		const publicBody = (publicDownload.body as Buffer).toString('latin1');
		expect(publicBody).not.toContain('GPS-SECRET-MARKER');
		expect(publicBody).toContain('JFIF');
		expect(publicBody.length).toBeLessThan(jpeg.length);

		// Public report detail lists it with a public path.
		const detail = await request(app).get(
			`/api/v1/reports/${report._id.toString()}`,
		);
		const publicEvidence = detail.body.data.evidence as JsonRecord[];
		expect(publicEvidence).toHaveLength(1);
		expect(publicEvidence[0].publicPath).toBe(
			`/api/evidence/${evidenceId}/download`,
		);

		// Moderator/Admin access to the ORIGINAL is unchanged.
		const adminDownload = await request(app)
			.get(`/api/v1/evidence/${evidenceId}/download`)
			.set('Authorization', `Bearer ${adminToken}`)
			.buffer(true)
			.parse((res, callback) => {
				const chunks: Buffer[] = [];
				res.on('data', (chunk: Buffer) => chunks.push(chunk));
				res.on('end', () => callback(null, Buffer.concat(chunks)));
			});
		expect(adminDownload.status).toBe(200);
		expect((adminDownload.body as Buffer).toString('latin1')).toContain(
			'GPS-SECRET-MARKER',
		);

		// Un-verifying removes the derivative and the public path.
		const unverified = await request(app)
			.patch(`/api/v1/evidence/${evidenceId}/verify`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ verified: false });
		expect(unverified.status).toBe(200);
		expect(dataOf(unverified.body).hasRedactedCopy).toBe(false);
		await request(app)
			.get(`/api/v1/evidence/${evidenceId}/download`)
			.expect(401);
	});

	it('legacy redacted_public flag without derivative: public download refuses, never original', async () => {
		const report = await makeReport({
			status: 'published',
			publishedAt: new Date(),
		});
		const legacy = await Evidence.create({
			reportId: report._id,
			type: 'image',
			filename: 'legacy.jpg',
			originalFilename: 'legacy.jpg',
			mimeType: 'image/jpeg',
			fileSize: 10,
			url: '/api/evidence/legacy/download',
			storageKey: 'legacy.jpg',
			verified: true,
			visibility: 'redacted_public',
		});
		const res = await request(app).get(
			`/api/v1/evidence/${legacy._id.toString()}/download`,
		);
		expect(res.status).toBe(403);
		expect(res.body.error.code).toBe('REDACTED_COPY_NOT_AVAILABLE');

		const detail = await request(app).get(
			`/api/v1/reports/${report._id.toString()}`,
		);
		expect(detail.body.data.evidence as JsonRecord[]).toHaveLength(0);
	});

	it('non-image evidence cannot be marked redacted_public', async () => {
		const report = await makeReport({
			status: 'published',
			publishedAt: new Date(),
		});
		const pdf = await Evidence.create({
			reportId: report._id,
			type: 'document',
			filename: 'doc.pdf',
			originalFilename: 'doc.pdf',
			mimeType: 'application/pdf',
			fileSize: 10,
			url: '/api/evidence/doc/download',
			storageKey: 'doc.pdf',
			verified: true,
			visibility: 'private',
		});
		const res = await request(app)
			.patch(`/api/v1/evidence/${pdf._id.toString()}/verify`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ verified: true, visibility: 'redacted_public' });
		expect(res.status).toBe(422);
		expect(res.body.error.code).toBe('REDACTED_COPY_UNSUPPORTED');
		const stored = await Evidence.findById(pdf._id).lean();
		expect(stored?.visibility).toBe('private');
	});

	it('people visibility: published + official_record public, hidden + legacy redacted Admin-only', async () => {
		await Person.create([
			{ slug: 'p0-hidden', name: 'পি০ লুকানো', nameVisibility: 'hidden' },
			{
				slug: 'p0-published',
				name: 'পি০ প্রকাশিত',
				nameVisibility: 'published',
			},
			{
				slug: 'p0-official',
				name: 'পি০ সরকারি নথি',
				nameVisibility: 'official_record',
			},
			{
				slug: 'p0-legacy-redacted',
				name: 'পি০ পুরনো রিডাক্টেড',
				nameVisibility: 'redacted',
			},
		]);

		const publicList = await request(app).get('/api/v1/people?limit=100');
		const publicSlugs = (publicList.body.data as JsonRecord[]).map(
			(row) => row.slug,
		);
		expect(publicSlugs).toContain('p0-published');
		expect(publicSlugs).toContain('p0-official');
		expect(publicSlugs).not.toContain('p0-hidden');
		expect(publicSlugs).not.toContain('p0-legacy-redacted');
		expect(JSON.stringify(publicList.body)).not.toContain('পি০ লুকানো');

		const modList = await request(app)
			.get('/api/v1/people?limit=100')
			.set('Authorization', `Bearer ${modAToken}`);
		const modSlugs = (modList.body.data as JsonRecord[]).map(
			(row) => row.slug,
		);
		expect(modSlugs).toContain('p0-official');
		expect(modSlugs).not.toContain('p0-hidden');
		expect(modSlugs).not.toContain('p0-legacy-redacted');

		await request(app).get('/api/v1/people/p0-official').expect(200);
		await request(app).get('/api/v1/people/p0-published').expect(200);
		await request(app).get('/api/v1/people/p0-hidden').expect(404);
		await request(app).get('/api/v1/people/p0-legacy-redacted').expect(404);
		await request(app)
			.get('/api/v1/people/p0-hidden')
			.set('Authorization', `Bearer ${modAToken}`)
			.expect(404);
		await request(app)
			.get('/api/v1/people/p0-hidden')
			.set('Authorization', `Bearer ${adminToken}`)
			.expect(200);
		await request(app)
			.get('/api/v1/people/p0-legacy-redacted')
			.set('Authorization', `Bearer ${adminToken}`)
			.expect(200);

		// Published-at-create is rejected server-side, whatever the UI does.
		const publishAtCreate = await request(app)
			.post('/api/v1/people')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				fullName: 'পি০ সরাসরি প্রকাশ',
				nameVisibility: 'official_record',
			});
		expect(publishAtCreate.status).toBe(400);
		expect(publishAtCreate.body.error.code).toBe(
			'PERSON_PUBLISH_AT_CREATE_FORBIDDEN',
		);

		// official_record filter returns exactly the official rows —
		// never legacy redacted, and vice versa.
		const officialFilter = await request(app)
			.get('/api/v1/people?visibility=official_record&limit=100')
			.set('Authorization', `Bearer ${adminToken}`);
		const officialSlugs = (officialFilter.body.data as JsonRecord[]).map(
			(row) => row.slug,
		);
		expect(officialSlugs).toContain('p0-official');
		expect(officialSlugs).not.toContain('p0-legacy-redacted');
		const redactedFilter = await request(app)
			.get('/api/v1/people?visibility=redacted&limit=100')
			.set('Authorization', `Bearer ${adminToken}`);
		const redactedRows = redactedFilter.body.data as JsonRecord[];
		expect(redactedRows.map((row) => row.slug)).toContain(
			'p0-legacy-redacted',
		);
		expect(redactedRows.map((row) => row.slug)).not.toContain(
			'p0-official',
		);
		expect(
			redactedRows.find((row) => row.slug === 'p0-legacy-redacted')
				?.isPublicName,
		).toBe(false);
		// A Moderator asking for hidden gets an honest empty list.
		const modHidden = await request(app)
			.get('/api/v1/people?visibility=hidden&limit=100')
			.set('Authorization', `Bearer ${modAToken}`);
		expect(modHidden.body.data).toEqual([]);

		// Admin choosing official_record via the API publishes the name
		// only with attestation + a published verified supporting report.
		const created = await request(app)
			.post('/api/v1/people')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ fullName: 'পি০ এপিআই সরকারি', nameVisibility: 'hidden' });
		expect(created.status).toBe(201);
		const slug = created.body.data.slug as string;
		await request(app).get(`/api/v1/people/${slug}`).expect(404);
		await makeReport({
			status: 'published',
			publishedAt: new Date(),
			accusedName: 'পি০ এপিআই সরকারি',
			verificationLevel: 'official_record',
		});
		const patched = await request(app)
			.patch(`/api/v1/people/${slug}/visibility`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ nameVisibility: 'official_record', publishAttested: true });
		expect(patched.status).toBe(200);
		expect(patched.body.data.nameVisibility).toBe('official_record');
		await request(app).get(`/api/v1/people/${slug}`).expect(200);

		// Hiding again removes public access.
		await request(app)
			.patch(`/api/v1/people/${slug}/visibility`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ nameVisibility: 'hidden' })
			.expect(200);
		await request(app).get(`/api/v1/people/${slug}`).expect(404);
	});

	it('person detail reports carry no accusedName/accusedDesignation keys', async () => {
		const person = await Person.create({
			slug: 'p0-detail-person',
			name: 'পি০ বিস্তারিত ব্যক্তি',
			designation: 'কর্মকর্তা',
			nameVisibility: 'official_record',
		});
		void person;
		await makeReport({
			status: 'published',
			publishedAt: new Date(),
			accusedName: 'পি০ বিস্তারিত ব্যক্তি',
			accusedDesignation: 'কর্মকর্তা',
		});
		const detail = await request(app).get('/api/v1/people/p0-detail-person');
		expect(detail.status).toBe(200);
		const reports = dataOf(detail.body).reports as JsonRecord[];
		expect(reports.length).toBeGreaterThan(0);
		for (const row of reports) {
			expect(row).not.toHaveProperty('accusedName');
			expect(row).not.toHaveProperty('accusedDesignation');
		}
	});
});


describe('reporter inbox, needs_info reply, appeal rules, audit slugs, overview counts', () => {
	it('needs_info delivers reporterMessage (not internal note) and reporter reply re-queues', async () => {
		const report = await makeReport({
			assignedTo: new Types.ObjectId(modAId),
			enableAnonymousInbox: true,
		});
		// Internal note alone is not a reporter-facing question.
		const missing = await request(app)
			.patch(`/api/v1/reports/${report._id}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ decision: 'request_info', moderatorNote: 'শুধু অভ্যন্তরীণ নোট' });
		expect(missing.status).toBe(400);
		expect(missing.body.error.code).toBe('REPORTER_MESSAGE_REQUIRED');

		const needsInfo = await request(app)
			.patch(`/api/v1/reports/${report._id}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({
				decision: 'request_info',
				moderatorNote: 'অভ্যন্তরীণ গোপন যুক্তি',
				reporterMessage: 'রসিদের ছবি ও ঘটনার সঠিক তারিখ পাঠান।',
			});
		expect(needsInfo.status).toBe(200);

		const track = await request(app)
			.get(`/api/v1/reports/track/${encodeURIComponent(report.caseId)}`)
			.set('X-Report-Token', 'known-test-token');
		expect(track.status).toBe(200);
		const tracked = dataOf(track.body);
		expect(tracked.status).toBe('needs_info');
		expect(tracked.canReply).toBe(true);
		expect(tracked.appealEligible).toBe(false);
		expect(tracked.reporterMessage).toBe('রসিদের ছবি ও ঘটনার সঠিক তারিখ পাঠান।');
		const messages = tracked.messages as JsonRecord[];
		expect(messages).toHaveLength(1);
		expect(messages[0].from).toBe('moderator');
		expect(messages[0].kind).toBe('needs_info');
		expect(JSON.stringify(track.body)).not.toContain('অভ্যন্তরীণ গোপন যুক্তি');
		expect(JSON.stringify(track.body)).not.toContain('moderatorNote');

		await request(app)
			.post(
				`/api/v1/reports/track/${encodeURIComponent(report.caseId)}/messages`,
			)
			.set('X-Report-Token', 'wrong-token')
			.send({ body: 'ভুল টোকেনে উত্তর' })
			.expect(403);

		const reply = await request(app)
			.post(
				`/api/v1/reports/track/${encodeURIComponent(report.caseId)}/messages`,
			)
			.set('X-Report-Token', 'known-test-token')
			.send({ body: 'তারিখ ১ ডিসেম্বর, রসিদের ছবি প্রমাণে যোগ করেছি।' });
		expect(reply.status).toBe(201);
		expect(dataOf(reply.body).status).toBe('under_review');
		expect(dataOf(reply.body).previousStatus).toBe('needs_info');
		expect((dataOf(reply.body).messages as JsonRecord[]).length).toBe(2);

		// Staff see the reporter reply on the internal detail.
		const detail = await request(app)
			.get(`/api/v1/reports/${report._id}`)
			.set('Authorization', `Bearer ${modAToken}`);
		expect(detail.status).toBe(200);
		const staffMessages = dataOf(detail.body).reporterMessages as JsonRecord[];
		expect(staffMessages.map((m) => m.from)).toEqual([
			'moderator',
			'reporter',
		]);

		// Standalone staff message: assigned moderator only.
		await request(app)
			.post(`/api/v1/reports/${report._id}/messages`)
			.set('Authorization', `Bearer ${modBToken}`)
			.send({ body: 'অন্য মডারেটরের বার্তা' })
			.expect(403);
		const staffMsg = await request(app)
			.post(`/api/v1/reports/${report._id}/messages`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ body: 'ধন্যবাদ, তথ্য পেয়েছি। যাচাই চলছে।' });
		expect(staffMsg.status).toBe(201);
		const trackAgain = await request(app)
			.get(`/api/v1/reports/track/${encodeURIComponent(report.caseId)}`)
			.set('X-Report-Token', 'known-test-token');
		expect((dataOf(trackAgain.body).messages as JsonRecord[]).length).toBe(3);
		expect(dataOf(trackAgain.body).reporterMessage).toBe(
			'ধন্যবাদ, তথ্য পেয়েছি। যাচাই চলছে।',
		);
	});

	it('rejected reporter sees the reason; closed case rejects replies honestly', async () => {
		const report = await makeReport({
			assignedTo: new Types.ObjectId(modAId),
		});
		const rejected = await request(app)
			.patch(`/api/v1/reports/${report._id}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({
				decision: 'reject',
				reporterMessage: 'একই ঘটনার নথি ইতিমধ্যে প্রকাশিত আছে।',
			});
		expect(rejected.status).toBe(200);
		const track = await request(app)
			.get(`/api/v1/reports/track/${encodeURIComponent(report.caseId)}`)
			.set('X-Report-Token', 'known-test-token');
		expect(dataOf(track.body).canReply).toBe(false);
		expect(dataOf(track.body).reporterMessage).toContain('ইতিমধ্যে প্রকাশিত');
		const reply = await request(app)
			.post(
				`/api/v1/reports/track/${encodeURIComponent(report.caseId)}/messages`,
			)
			.set('X-Report-Token', 'known-test-token')
			.send({ body: 'আরও তথ্য দিতে চাই' });
		expect(reply.status).toBe(409);
		expect(reply.body.error.code).toBe('REPORT_CLOSED');
	});

	it('inbox opt-out blocks general contact but not decision messages', async () => {
		const report = await makeReport({
			assignedTo: new Types.ObjectId(modAId),
			enableAnonymousInbox: false,
		});
		// Standalone staff message is general contact: blocked.
		const standalone = await request(app)
			.post(`/api/v1/reports/${report._id}/messages`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ body: 'সাধারণ বার্তা' });
		expect(standalone.status).toBe(403);
		expect(standalone.body.error.code).toBe('INBOX_DISABLED');
		// Reporter cannot open a general thread either; canReply honest.
		const track = await request(app)
			.get(`/api/v1/reports/track/${encodeURIComponent(report.caseId)}`)
			.set('X-Report-Token', 'known-test-token');
		expect(dataOf(track.body).canReply).toBe(false);
		const reply = await request(app)
			.post(
				`/api/v1/reports/track/${encodeURIComponent(report.caseId)}/messages`,
			)
			.set('X-Report-Token', 'known-test-token')
			.send({ body: 'নিজে থেকে তথ্য যোগ করছি' });
		expect(reply.status).toBe(403);
		expect(reply.body.error.code).toBe('INBOX_DISABLED');
		// needs_info is the decision exception: question recorded,
		// reporter may answer it, then general contact closes again.
		const needsInfo = await request(app)
			.patch(`/api/v1/reports/${report._id}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({
				decision: 'request_info',
				reporterMessage: 'ঘটনার তারিখটি জানান।',
			});
		expect(needsInfo.status).toBe(200);
		const trackNeedsInfo = await request(app)
			.get(`/api/v1/reports/track/${encodeURIComponent(report.caseId)}`)
			.set('X-Report-Token', 'known-test-token');
		expect(dataOf(trackNeedsInfo.body).canReply).toBe(true);
		const answer = await request(app)
			.post(
				`/api/v1/reports/track/${encodeURIComponent(report.caseId)}/messages`,
			)
			.set('X-Report-Token', 'known-test-token')
			.send({ body: 'তারিখ ১ ডিসেম্বর।' });
		expect(answer.status).toBe(201);
		// Reject reason still reaches the tracking page despite opt-out.
		const rejected = await request(app)
			.patch(`/api/v1/reports/${report._id}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({
				decision: 'reject',
				reporterMessage: 'যথেষ্ট তথ্য পাওয়া যায়নি।',
			});
		expect(rejected.status).toBe(200);
		const trackRejected = await request(app)
			.get(`/api/v1/reports/track/${encodeURIComponent(report.caseId)}`)
			.set('X-Report-Token', 'known-test-token');
		expect(dataOf(trackRejected.body).reporterMessage).toContain(
			'যথেষ্ট তথ্য',
		);
	});

	it('appeal accepts published/resolved/archived and Case ID spellings, not unpublished', async () => {
		for (const status of ['resolved', 'archived'] as const) {
			const report = await makeReport({
				status,
				publishedAt: new Date(),
			});
			const digits = report.caseId.replace(/[^০-৯]/g, '');
			const latin = digits.replace(/[০-৯]/g, (d) =>
				String('০১২৩৪৫৬৭৮৯'.indexOf(d)),
			);
			const created = await request(app).post('/api/v1/appeals').send({
				// Track CTA / typed spelling must resolve to the same case.
				caseId: `SHI-${latin}`,
				reason: 'incorrect_info',
				description: 'প্রকাশিত তথ্যে একটি ভুল আছে, সংশোধন প্রয়োজন।',
			});
			expect(created.status).toBe(201);
			expect(dataOf(created.body).caseId).toBe(report.caseId);
			expect(dataOf(created.body).reportStatus).toBe(status);
			expect(dataOf(created.body).contactEmailStored).toBe(false);
			expect(typeof dataOf(created.body).mailConfigured).toBe('boolean');

			const track = await request(app)
				.get(`/api/v1/reports/track/${encodeURIComponent(report.caseId)}`)
				.set('X-Report-Token', 'known-test-token');
			expect(dataOf(track.body).appealEligible).toBe(true);
			expect(dataOf(track.body).publicSlug).toBe(report.caseId);
		}
		const unpublished = await makeReport({ status: 'needs_info' });
		await request(app)
			.post('/api/v1/appeals')
			.send({
				caseId: unpublished.caseId,
				reason: 'incorrect_info',
				description: 'অপ্রকাশিত নথির জন্য আপিল করা যাবে না।',
			})
			.expect(404);
	});

	it('appeal uphold requires explicit reportAction and never removes silently', async () => {
		const report = await makeReport({
			status: 'published',
			publishedAt: new Date(),
			assignedTo: new Types.ObjectId(modAId),
		});
		const created = await request(app).post('/api/v1/appeals').send({
			reportSlug: report.caseId,
			reason: 'incorrect_info',
			description: 'তারিখটি ভুল ছাপা হয়েছে, সংশোধন করে আবার প্রকাশ করুন।',
		});
		expect(created.status).toBe(201);
		const appealId = dataOf(created.body).id as string;

		const detail = await request(app)
			.get(`/api/v1/appeals/${appealId}`)
			.set('Authorization', `Bearer ${modAToken}`);
		expect(dataOf(detail.body).reportStatus).toBe('published');
		expect(dataOf(detail.body).suggestedReportAction).toBe('redact_review');
		// Moderator options exclude Admin-only remove.
		expect(dataOf(detail.body).reportActionOptions).toEqual([
			'redact_review',
			'none',
		]);
		expect(dataOf(detail.body).canRemoveReport).toBe(false);

		const silent = await request(app)
			.patch(`/api/v1/appeals/${appealId}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({ status: 'upheld', resolution: 'ভুলটি স্বীকার করা হলো' });
		expect(silent.status).toBe(400);
		expect(silent.body.error.code).toBe('REPORT_ACTION_REQUIRED');
		expect((await Report.findById(report._id).lean())?.status).toBe(
			'published',
		);
		expect((await Appeal.findById(appealId).lean())?.status).toBe('received');

		const explicitNone = await request(app)
			.patch(`/api/v1/appeals/${appealId}/status`)
			.set('Authorization', `Bearer ${modAToken}`)
			.send({
				status: 'upheld',
				resolution: 'তারিখ সংশোধনের নোট যোগ করা হলো, নথি থাকবে',
				reportAction: 'none',
			});
		expect(explicitNone.status).toBe(200);
		expect(
			(dataOf(explicitNone.body).reportEffect as JsonRecord).applied,
		).toBe(false);
		expect((await Report.findById(report._id).lean())?.status).toBe(
			'published',
		);

		const audit = await AuditLog.findOne({
			action: 'appeal:status_change',
			targetId: appealId,
		}).sort({ createdAt: -1 });
		const details = audit?.details as JsonRecord;
		expect(details.reportAction).toBe('none');
		expect(details.reportActionExplicit).toBe(true);

		// Reporter learns the appeal outcome in the token inbox.
		const track = await request(app)
			.get(`/api/v1/reports/track/${encodeURIComponent(report.caseId)}`)
			.set('X-Report-Token', 'known-test-token');
		const kinds = (dataOf(track.body).messages as JsonRecord[]).map(
			(m) => m.kind,
		);
		expect(kinds).toContain('appeal_decision');
	});

	it('audit-log filter accepts dotted, colon and legacy slugs; search finds actor', async () => {
		const report = await makeReport({});
		await publishReport(report._id.toString(), adminToken);

		for (const action of [
			'report.publish',
			'report:moderate:publish',
			'report.moderate.publish',
		]) {
			const res = await request(app)
				.get(
					`/api/v1/admin/audit-logs?action=${encodeURIComponent(action)}&limit=100`,
				)
				.set('Authorization', `Bearer ${adminToken}`);
			expect(res.status).toBe(200);
			const rows = res.body.data as JsonRecord[];
			expect(rows.length).toBeGreaterThan(0);
			expect(rows.every((row) => row.action === 'report.publish')).toBe(true);
			expect(rows.every((row) => row.rawAction === 'report:moderate:publish')).toBe(
				true,
			);
		}

		const appealLogs = await request(app)
			.get('/api/v1/admin/audit-logs?action=appeal.decision&limit=100')
			.set('Authorization', `Bearer ${adminToken}`);
		expect((appealLogs.body.data as JsonRecord[]).length).toBeGreaterThan(0);
		expect(
			(appealLogs.body.data as JsonRecord[])[0].summary,
		).toContain('আপিলের সিদ্ধান্ত');

		const byActor = await request(app)
			.get('/api/v1/admin/audit-logs?search=Admin&limit=100')
			.set('Authorization', `Bearer ${adminToken}`);
		expect((byActor.body.data as JsonRecord[]).length).toBeGreaterThan(0);
	});

	it('reports list/detail send publicEvidenceCount matching the public surface', async () => {
		const report = await makeReport({
			status: 'published',
			publishedAt: new Date(),
		});
		const base = {
			reportId: report._id,
			type: 'image',
			url: '/api/v1/evidence/x/download',
			filename: 'x.png',
			originalFilename: 'x.png',
			fileSize: 100,
			mimeType: 'image/png',
		};
		await Evidence.create([
			// Counted: verified + redacted_public + real derivative.
			{
				...base,
				visibility: 'redacted_public',
				verified: true,
				redactedStorageKey: 'redacted/x.png',
			},
			// Not counted: private, unverified, or flag without derivative.
			{ ...base, visibility: 'private', verified: true },
			{
				...base,
				visibility: 'redacted_public',
				verified: false,
				redactedStorageKey: 'redacted/y.png',
			},
			{ ...base, visibility: 'redacted_public', verified: true },
		]);

		const list = await request(app).get('/api/v1/reports?limit=100');
		expect(list.status).toBe(200);
		const row = (list.body.data as JsonRecord[]).find(
			(item) => item.id === report._id.toString(),
		);
		expect(row?.publicEvidenceCount).toBe(1);

		const detail = await request(app).get(
			`/api/v1/reports/${report._id.toString()}`,
		);
		expect(detail.status).toBe(200);
		expect(dataOf(detail.body).publicEvidenceCount).toBe(1);
		expect((dataOf(detail.body).evidence as JsonRecord[]).length).toBe(1);
	});

	it('overview counts are true totals, not capped-sample lengths', async () => {
		for (let i = 0; i < 12; i += 1) {
			await makeReport({ status: 'received', piiFindings: ['phone'] });
		}
		const res = await request(app)
			.get('/api/v1/admin/stats')
			.set('Authorization', `Bearer ${adminToken}`);
		expect(res.status).toBe(200);
		const data = dataOf(res.body);
		const counts = data.counts as JsonRecord;
		expect(data.scope).toBe('all');
		expect(counts.piiCount as number).toBeGreaterThanOrEqual(12);
		expect(data.piiCount).toBe(counts.piiCount);
		expect((data.piiAlerts as JsonRecord[]).length).toBeLessThanOrEqual(10);
		expect(data.piiAlertsTruncated).toBe(true);
		expect(typeof counts.appealsPending).toBe('number');
		expect(typeof counts.appealsUrgent).toBe('number');
		expect(typeof counts.flagsOpen).toBe('number');
		expect(counts.todayTimezone).toBe('Asia/Dhaka');
		const metrics = data.metrics as JsonRecord[];
		expect(metrics.find((m) => m.key === 'pii')?.value).toBe(counts.piiCount);
		expect(metrics.find((m) => m.key === 'published')?.value).toBe(
			counts.published,
		);
		expect(counts.publishedOrResolved).toBe(
			(counts.published as number) + (counts.resolved as number),
		);

		const modRes = await request(app)
			.get('/api/v1/admin/stats')
			.set('Authorization', `Bearer ${modAToken}`);
		expect(dataOf(modRes.body).scope).toBe('moderator');
		expect(dataOf(modRes.body).scopeLabel).toBeTruthy();
	});
});


describe('admin safety: lockout race, people auto-hide, candidate link, money scope', () => {
	it('money figures carry scope labels (all-statuses is not verified)', async () => {
		const adminStats = await request(app)
			.get('/api/v1/statistics?scope=all')
			.set('Authorization', `Bearer ${adminToken}`);
		expect(adminStats.status).toBe(200);
		const all = dataOf(adminStats.body);
		expect(all.scope).toBe('all');
		expect(all.scopeLabel as string).toContain('সব অবস্থার');
		const allMoneyScope = all.moneyScope as JsonRecord;
		expect(allMoneyScope.statusScope).toBe('all_statuses');
		expect(allMoneyScope.includesUnpublished).toBe(true);
		expect(allMoneyScope.includesRejectedOrRemoved).toBe(true);
		expect(allMoneyScope.verifiedOnly).toBe(false);
		expect((all.totals as JsonRecord).moneyScopeLabel).toBe(
			allMoneyScope.label,
		);
		expect(
			((all.money as JsonRecord).labels as JsonRecord).total as string,
		).toContain('যাচাইকৃত নয়');
		for (const row of all.byMoneyType as JsonRecord[]) {
			expect(row.label).toBeTruthy();
		}

		const publicStats = await request(app).get('/api/v1/statistics');
		const pub = dataOf(publicStats.body);
		expect(pub.scope).toBe('published');
		const pubMoneyScope = pub.moneyScope as JsonRecord;
		expect(pubMoneyScope.includesUnpublished).toBe(false);
		expect(pubMoneyScope.includesRejectedOrRemoved).toBe(false);
	});

	it('institution candidate create links the reports that named it', async () => {
		const name = 'ক্যান্ডিডেট লিংক অফিস';
		const r1 = await makeReport({
			institutionName: name,
			area: 'shibchar-sadar',
		});
		const r2 = await makeReport({
			institutionName: `  ${name} `,
			area: 'shibchar-sadar',
			status: 'published',
			publishedAt: new Date(),
		});
		const other = await Institution.create({
			slug: 'candidate-link-other',
			nameBn: 'অন্য প্রতিষ্ঠান লিংক',
			category: 'other',
			type: 'government',
			area: 'shibchar-sadar',
		});
		const alreadyLinked = await makeReport({
			institutionName: name,
			institutionId: other._id,
		});

		// Admin edits the name while creating; candidateName + caseIds
		// still join the candidate's unlinked reports.
		const created = await request(app)
			.post('/api/v1/institutions')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				nameBn: 'ক্যান্ডিডেট লিংক অফিস (সংশোধিত)',
				candidateName: name,
				candidateArea: 'shibchar-sadar',
				candidateCaseIds: [r1.caseId, r2.caseId],
			});
		expect(created.status).toBe(201);
		expect(created.body.data.linkedReportCount).toBe(2);
		expect(created.body.data.linkedCaseIds).toEqual(
			expect.arrayContaining([r1.caseId, r2.caseId]),
		);
		const institutionId = created.body.data._id as string;
		for (const report of [r1, r2]) {
			const stored = await Report.findById(report._id).lean();
			expect(String(stored?.institutionId)).toBe(institutionId);
		}
		// Already-linked reports are never stolen.
		const untouched = await Report.findById(alreadyLinked._id).lean();
		expect(String(untouched?.institutionId)).toBe(String(other._id));
	});

	it('public person auto-hides when supporting published reports go away', async () => {
		const report = await makeReport({
			status: 'published',
			publishedAt: new Date(),
			accusedName: 'অটোহাইড ব্যক্তি',
			accusedDesignation: 'কর্মকর্তা',
			verificationLevel: 'corroborated',
		});
		const created = await request(app)
			.post('/api/v1/people')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ fullName: 'অটোহাইড ব্যক্তি', designation: 'কর্মকর্তা' });
		expect(created.status).toBe(201);
		const slug = created.body.data.slug as string;
		const published = await request(app)
			.patch(`/api/v1/people/${slug}/visibility`)
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ nameVisibility: 'approved', publishAttested: true });
		expect(published.status).toBe(200);
		await request(app).get(`/api/v1/people/${slug}`).expect(200);

		await Report.updateOne(
			{ _id: report._id },
			{ $set: { status: 'under_review' } },
		);
		const { recomputePersonCounts } =
			await import('@/modules/people/personLink.service');
		const admin = await User.findOne({ email: 'admin@test.local' }).lean();
		const result = await recomputePersonCounts(
			created.body.data._id as string,
			String(admin?._id),
		);
		expect(result.autoHidden).toBe(true);
		const stored = await Person.findOne({ slug }).lean();
		expect(stored?.nameVisibility).toBe('hidden');
		expect(stored?.visibilityAutoHideReason).toBeTruthy();
		await request(app).get(`/api/v1/people/${slug}`).expect(404);
	});

	it('concurrent demote-each-other cannot reach zero active Admins', async () => {
		const mkAdmin = async (email: string) => {
			const res = await request(app)
				.post('/api/v1/admin/users')
				.set('Authorization', `Bearer ${adminToken}`)
				.send({
					name: email,
					email,
					password: STRONG,
					role: 'Admin',
				});
			expect(res.status).toBe(201);
			return {
				id: dataOf(res.body).id as string,
				token: await login(email),
			};
		};
		const a1 = await mkAdmin('guard-a1@test.local');
		const a2 = await mkAdmin('guard-a2@test.local');
		// Isolate: only a1/a2 are active Admins during the race.
		const others = await User.find({
			role: 'Admin',
			isActive: { $ne: false },
			_id: { $nin: [a1.id, a2.id] },
		})
			.select('_id')
			.lean();
		const otherIds = others.map((row) => row._id);
		await User.updateMany(
			{ _id: { $in: otherIds } },
			{ $set: { isActive: false } },
		);
		try {
			const [r1, r2] = await Promise.all([
				request(app)
					.patch(`/api/v1/admin/users/${a2.id}/role`)
					.set('Authorization', `Bearer ${a1.token}`)
					.send({ role: 'Moderator' }),
				request(app)
					.patch(`/api/v1/admin/users/${a1.id}/role`)
					.set('Authorization', `Bearer ${a2.token}`)
					.send({ role: 'Moderator' }),
			]);
			expect([r1.status, r2.status].sort()).toEqual([200, 409]);
			const loser = r1.status === 409 ? r1 : r2;
			expect(loser.body.error.code).toBe('LAST_ADMIN');
			expect(
				await User.countDocuments({
					role: 'Admin',
					isActive: { $ne: false },
				}),
			).toBe(1);
		} finally {
			await User.updateMany(
				{ _id: { $in: otherIds } },
				{ $set: { isActive: true } },
			);
			await User.deleteMany({ _id: { $in: [a1.id, a2.id] } });
		}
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
