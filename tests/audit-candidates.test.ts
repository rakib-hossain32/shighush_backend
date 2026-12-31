import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import fs from 'fs';
import path from 'path';

import app from '@/app';
import User from '@/modules/users/user.model';
import Report from '@/modules/reports/report.model';
import Person from '@/modules/people/person.model';
import Institution from '@/modules/institutions/institution.model';
import AuditLog from '@/modules/admin/auditLog.model';
import CandidateDismissal from '@/modules/candidates/candidateDismissal.model';
import { nextCaseId } from '@/modules/reports/caseId.service';
import { hashSecretToken } from '@/shared/lib/secretToken';

/**
 * Audit-log human targets + login events, and candidate queue
 * link-existing / dismiss (institution + person).
 */

let mongo: MongoMemoryServer;
let adminToken = '';
const STRONG = 'StrongPass1!x';

type JsonRecord = Record<string, unknown>;
const dataOf = (body: JsonRecord) => body.data as JsonRecord;

async function makeReport(overrides: JsonRecord = {}) {
	const caseId = await nextCaseId();
	return Report.create({
		caseId,
		title: 'নমুনা অভিযোগের শিরোনাম',
		summary: 'নমুনা সারসংক্ষেপ',
		institutionName: 'অজানা দফতর',
		category: 'bribery',
		area: 'bandarkhola',
		incidentDate: new Date('2026-12-01'),
		narrative: 'মূল বিবরণ যা সংরক্ষিত থাকতে হবে।',
		secretTokenHash: hashSecretToken(`token-${caseId}`),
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

beforeAll(async () => {
	const dbPath = path.join(process.cwd(), '.tmp', 'mongo-test-audit');
	fs.mkdirSync(dbPath, { recursive: true });
	mongo = await MongoMemoryServer.create({ instance: { dbPath } });
	await mongoose.connect(mongo.getUri());
	await Promise.all([
		User.syncIndexes(),
		Report.syncIndexes(),
		Person.syncIndexes(),
		Institution.syncIndexes(),
		AuditLog.syncIndexes(),
		CandidateDismissal.syncIndexes(),
	]);
	await User.create({
		name: 'Admin',
		email: 'admin@test.local',
		password: STRONG,
		role: 'Admin',
	});
});

afterAll(async () => {
	await mongoose.disconnect();
	await mongo.stop();
});

describe('login audit events', () => {
	it('records login success and failed login for a real account', async () => {
		await request(app)
			.post('/api/v1/auth/login')
			.send({ email: 'admin@test.local', password: 'WrongPass1!x' })
			.expect(401);
		const res = await request(app)
			.post('/api/v1/auth/login')
			.send({ email: 'admin@test.local', password: STRONG })
			.expect(200);
		adminToken = dataOf(res.body as JsonRecord).token as string;

		const actions = (await AuditLog.find().select('action').lean()).map(
			(l) => l.action,
		);
		expect(actions).toContain('auth:login_failed');
		expect(actions).toContain('auth:login');
	});

	it('audit list gives human target label, not only Mongo ID', async () => {
		const report = await makeReport({ institutionName: 'অডিট নমুনা দফতর' });
		const admin = await User.findOne({ email: 'admin@test.local' }).lean();
		await AuditLog.create({
			userId: admin!._id,
			action: 'report:moderate:publish',
			targetType: 'report',
			targetId: report._id.toString(),
			details: { verificationLevel: 'evidence_attached' },
		});
		const res = await request(app)
			.get('/api/v1/admin/audit-logs?action=report:moderate:publish')
			.set('Authorization', `Bearer ${adminToken}`)
			.expect(200);
		const rows = (res.body as JsonRecord).data as JsonRecord[];
		expect(rows).toHaveLength(1);
		const target = rows[0].target as JsonRecord;
		expect(target.label).toBe(`কেস ${report.caseId}`);
		expect(target.caseId).toBe(report.caseId);
		expect(rows[0].rawAction).toBe('report:moderate:publish');
		// Bengali summary, no raw enum leak.
		expect(String(rows[0].summary)).toContain('প্রমাণ সংযুক্ত');
		expect(String(rows[0].summary)).not.toContain('evidence_attached');
	});
});

describe('institution candidate link/dismiss', () => {
	it('link-existing joins unlinked reports; create also links', async () => {
		const institution = await Institution.create({
			slug: 'upazila-parishad',
			nameBn: 'উপজেলা পরিষদ',
			category: 'administration',
			type: 'government',
			area: 'shibchar-municipality',
		});
		const r1 = await makeReport({ institutionName: 'অজানা দফতর' });
		const r2 = await makeReport({ institutionName: 'অজানা  দফতর' });
		const otherArea = await makeReport({
			institutionName: 'অজানা দফতর',
			area: 'other-union',
		});

		const res = await request(app)
			.post('/api/v1/institutions/candidates/link')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				name: 'অজানা দফতর',
				area: 'bandarkhola',
				institutionId: institution._id.toString(),
			})
			.expect(200);
		expect(dataOf(res.body as JsonRecord).linkedReports).toBe(2);
		expect(
			String((await Report.findById(r1._id).lean())!.institutionId),
		).toBe(institution._id.toString());
		expect((await Report.findById(r2._id).lean())!.institutionId).toBeTruthy();
		// Different area group is a different decision — untouched.
		expect(
			(await Report.findById(otherArea._id).lean())!.institutionId,
		).toBeFalsy();
	});

	it('dismiss removes the candidate from the queue', async () => {
		await makeReport({ institutionName: 'ভুয়া প্রতিষ্ঠান নাম' });
		let res = await request(app)
			.get('/api/v1/institutions/candidates?search=ভুয়া')
			.set('Authorization', `Bearer ${adminToken}`)
			.expect(200);
		expect(((res.body as JsonRecord).data as unknown[]).length).toBe(1);

		await request(app)
			.post('/api/v1/institutions/candidates/dismiss')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ name: 'ভুয়া প্রতিষ্ঠান নাম', area: 'bandarkhola' })
			.expect(200);

		res = await request(app)
			.get('/api/v1/institutions/candidates?search=ভুয়া')
			.set('Authorization', `Bearer ${adminToken}`)
			.expect(200);
		expect(((res.body as JsonRecord).data as unknown[]).length).toBe(0);
	});
});

describe('person candidate link/dismiss', () => {
	it('link merges name variant into existing record; dismiss hides junk', async () => {
		const person = await Person.create({
			slug: 'karim-uddin',
			name: 'করিম উদ্দিন',
			designation: 'কর্মকর্তা',
			nameVisibility: 'hidden',
		});
		const report = await makeReport({
			accusedName: 'জনাব করিম উদ্দিন',
			accusedDesignation: 'কর্মকর্তা',
		});
		const res = await request(app)
			.post('/api/v1/people/candidates/link')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({
				name: 'জনাব করিম উদ্দিন',
				designation: 'কর্মকর্তা',
				personId: person._id.toString(),
			})
			.expect(200);
		expect(dataOf(res.body as JsonRecord).linkedReports).toBe(1);
		expect((await Report.findById(report._id).lean())!.accusedName).toBe(
			'করিম উদ্দিন',
		);

		await makeReport({ accusedName: 'ভুয়া ব্যক্তি', accusedDesignation: 'কেউ' });
		await request(app)
			.post('/api/v1/people/candidates/dismiss')
			.set('Authorization', `Bearer ${adminToken}`)
			.send({ name: 'ভুয়া ব্যক্তি', designation: 'কেউ' })
			.expect(200);
		const list = await request(app)
			.get('/api/v1/people/candidates?search=ভুয়া')
			.set('Authorization', `Bearer ${adminToken}`)
			.expect(200);
		expect(((list.body as JsonRecord).data as unknown[]).length).toBe(0);
	});
});
