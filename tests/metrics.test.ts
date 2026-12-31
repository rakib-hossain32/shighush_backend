import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

import app from '@/app';
import Report from '@/modules/reports/report.model';
import Evidence from '@/modules/evidence/evidence.model';
import Institution from '@/modules/institutions/institution.model';
import InstitutionResponse from '@/modules/institutions/institutionResponse.model';
import Person from '@/modules/people/person.model';
import { hashSecretToken } from '@/shared/lib/secretToken';

/**
 * Metrics aggregates (audit 02/05/06/07/14): institution metrics +
 * published responses, people institution + metrics, area money /
 * verification tiles with an honest unknown bucket, and statistics
 * headline fixes (period trend, mentioned institutions, money
 * average/median/split, resolved included).
 */

let mongo: MongoMemoryServer;
type JsonRecord = Record<string, unknown>;
const dataOf = (body: JsonRecord) => body.data as JsonRecord;
const DAY = 24 * 60 * 60 * 1000;
let caseSeq = 0;

async function makeReport(overrides: JsonRecord = {}) {
	caseSeq += 1;
	return Report.create({
		caseId: `শি-${9000 + caseSeq}`,
		title: 'মেট্রিক্স পরীক্ষার অভিযোগ',
		summary: 'সারসংক্ষেপ',
		institutionName: 'মেট্রিক্স অফিস',
		category: 'bribery',
		area: 'kanthalbari',
		incidentDate: new Date(Date.now() - 5 * DAY),
		narrative: 'মেট্রিক্স পরীক্ষার জন্য যথেষ্ট লম্বা বিবরণ এখানে দেওয়া হলো।',
		secretTokenHash: hashSecretToken('metrics-test-token'),
		status: 'published',
		verificationLevel: 'unverified',
		publishedAt: new Date(),
		consent: {
			truthAcknowledged: true,
			policyAcknowledged: true,
			acknowledgedAt: new Date(),
		},
		...overrides,
	});
}

async function makeEvidence(reportId: unknown, overrides: JsonRecord = {}) {
	return Evidence.create({
		reportId,
		type: 'document',
		url: '/api/v1/evidence/x/download',
		filename: 'proof.pdf',
		originalFilename: 'proof.pdf',
		fileSize: 1024,
		mimeType: 'application/pdf',
		storageProvider: 'local',
		storageKey: `metrics-${String(reportId)}-${Math.random()}`,
		visibility: 'private',
		verified: false,
		...overrides,
	});
}

beforeAll(async () => {
	mongo = await MongoMemoryServer.create();
	await mongoose.connect(mongo.getUri());

	const instA = await Institution.create({
		slug: 'metrics-office',
		nameBn: 'মেট্রিক্স অফিস',
		category: 'government',
		type: 'government',
		area: 'kanthalbari',
		status: 'active',
	});
	await Institution.create({
		slug: 'quiet-office',
		nameBn: 'নীরব অফিস',
		category: 'government',
		type: 'government',
		area: 'dattapara',
		status: 'active',
	});
	await Institution.create({
		slug: 'archived-office',
		nameBn: 'আর্কাইভ অফিস',
		category: 'government',
		type: 'government',
		area: 'dattapara',
		status: 'archived',
	});

	const accused = {
		accusedName: 'পরীক্ষা ব্যক্তি',
		accusedDesignation: 'কর্মকর্তা',
	};
	const r1 = await makeReport({
		institutionId: instA._id,
		moneyAmount: 1000,
		moneyType: 'requested',
		officialFee: 200,
		verificationLevel: 'corroborated',
		publishedAt: new Date(Date.now() - 5 * 60 * 1000),
		...accused,
	});
	const r2 = await makeReport({
		institutionId: instA._id,
		category: 'fraud',
		moneyAmount: 3000,
		moneyType: 'paid',
		verificationLevel: 'corroborated',
		publishedAt: new Date(Date.now() - 10 * DAY),
		...accused,
	});
	await makeReport({
		institutionId: instA._id,
		status: 'resolved',
		moneyAmount: 2000,
		moneyType: 'unknown',
		area: 'shibchar-sadar',
		publishedAt: new Date(Date.now() - 100 * DAY),
	});
	await makeReport({
		institutionId: instA._id,
		category: 'extortion',
		area: 'unknown',
		publishedAt: new Date(Date.now() - 200 * DAY),
		...accused,
	});
	const r5 = await makeReport({
		institutionName: 'অন্য অফিস',
		area: 'dattapara',
		moneyAmount: 500,
		moneyType: 'paid',
		publishedAt: new Date(Date.now() - 2 * DAY),
	});
	await makeReport({
		institutionName: 'অজানা প্রতিষ্ঠান',
		institutionNameUnknown: true,
		area: 'unknown',
		moneyAmount: 700,
		moneyType: 'requested',
		publishedAt: new Date(Date.now() - 2 * DAY),
	});
	// Unpublished: must never enter public aggregates.
	await makeReport({
		institutionId: instA._id,
		status: 'received',
		moneyAmount: 99999,
		moneyType: 'paid',
		publishedAt: undefined,
	});

	await makeEvidence(r1._id);
	await makeEvidence(r2._id, { visibility: 'redacted_public', verified: true });
	await makeEvidence(r5._id);

	const staffId = new Types.ObjectId();
	await InstitutionResponse.create({
		reportId: r1._id,
		institutionId: instA._id,
		body: 'প্রতিষ্ঠানের প্রকাশিত জবাব এখানে দেওয়া হলো।',
		verified: true,
		status: 'published',
		createdBy: staffId,
		respondedAt: new Date(Date.now() - DAY),
	});
	await InstitutionResponse.create({
		reportId: r2._id,
		institutionId: instA._id,
		body: 'লুকানো জবাব প্রকাশ্যে যাবে না কখনোই।',
		verified: false,
		status: 'hidden',
		createdBy: staffId,
		respondedAt: new Date(Date.now() - DAY),
	});
	// Linked by institutionId but attached to an unlinked report.
	await InstitutionResponse.create({
		reportId: r5._id,
		institutionId: instA._id,
		body: 'অন্য নথিতে দেওয়া প্রতিষ্ঠানের জবাব।',
		contactEmail: 'private@example.com',
		verified: false,
		status: 'published',
		createdBy: staffId,
		respondedAt: new Date(Date.now() - 2 * DAY),
	});

	await Person.create({
		slug: 'metrics-person',
		name: 'পরীক্ষা ব্যক্তি',
		designation: 'কর্মকর্তা',
		institutionId: instA._id,
		institutionSlug: 'metrics-office',
		nameVisibility: 'published',
		reportCount: 3,
		verifiedCount: 2,
	});
});

afterAll(async () => {
	await mongoose.disconnect();
	await mongo.stop();
});

describe('institution metrics + responses', () => {
	it('detail sends the full metrics object and published responses', async () => {
		const res = await request(app).get('/api/v1/institutions/metrics-office');
		expect(res.status).toBe(200);
		const data = dataOf(res.body as JsonRecord);
		const metrics = data.metrics as JsonRecord;
		expect(metrics.totalReports).toBe(4);
		expect(metrics.publishedReports).toBe(3);
		expect(metrics.resolvedReports).toBe(1);
		expect(metrics.recentReports).toBe(2);
		expect(metrics.recentReports90).toBe(2);
		expect(metrics.evidenceRate).toBe(0.5);
		expect(metrics.responseRate).toBe(0.25);
		expect(metrics.reportedAmount).toBe(6000);
		const money = metrics.money as JsonRecord;
		expect((money.requested as JsonRecord).total).toBe(1000);
		expect((money.paid as JsonRecord).total).toBe(3000);
		expect((money.unknown as JsonRecord).total).toBe(2000);
		expect(money.median).toBe(2000);
		expect(money.average).toBe(2000);
		expect(money.count).toBe(3);
		expect((money.excessOverOfficialFee as JsonRecord).total).toBe(800);
		const byCategory = metrics.byCategory as Array<JsonRecord>;
		expect(byCategory.find((r) => r.category === 'bribery')?.count).toBe(2);
		const byStatus = metrics.byStatus as Array<JsonRecord>;
		expect(byStatus.find((r) => r.status === 'resolved')?.count).toBe(1);
		const byVerification = metrics.byVerification as Array<JsonRecord>;
		expect(byVerification.find((r) => r.level === 'corroborated')?.count).toBe(
			2,
		);
		const trend = metrics.trend as Array<JsonRecord>;
		expect(trend).toHaveLength(12);
		// Resolved report (100d ago) is inside the 12-month trend.
		expect(
			trend.reduce((sum, bucket) => sum + (bucket.count as number), 0),
		).toBe(4);

		const responses = data.responses as Array<JsonRecord>;
		expect(responses).toHaveLength(2);
		expect(JSON.stringify(responses)).toContain('প্রকাশিত জবাব');
		expect(JSON.stringify(responses)).not.toContain('লুকানো জবাব');
		expect(JSON.stringify(responses)).not.toContain('private@example.com');
		expect(responses[0].institutionSlug).toBe('metrics-office');
		expect(responses[0].reportCaseId).toBeTruthy();
		expect((data.responsesMeta as JsonRecord).total).toBe(2);
		expect((metrics.responses as JsonRecord).count).toBe(2);
		expect((metrics.responses as JsonRecord).reportsAnswered).toBe(1);
		expect((metrics.responses as JsonRecord).verifiedCount).toBe(1);

		const recent = data.recentReports as Array<JsonRecord>;
		expect(recent[0].moneyAmount).toBe(1000);
		expect(recent[0].moneyType).toBe('requested');
		expect(recent[0].evidenceCount).toBe(1);
		expect(recent[0].responseCount).toBe(1);
	});

	it('list cards carry real metrics instead of fabricated zeros', async () => {
		const res = await request(app).get('/api/v1/institutions?limit=100');
		expect(res.status).toBe(200);
		const rows = res.body.data as Array<JsonRecord>;
		const card = rows.find((row) => row.slug === 'metrics-office');
		const metrics = card!.metrics as JsonRecord;
		expect(metrics.recentReports).toBe(2);
		expect(metrics.evidenceRate).toBe(0.5);
		expect(metrics.responseRate).toBe(0.25);
		expect(metrics.reportedAmount).toBe(6000);
		const quiet = rows.find((row) => row.slug === 'quiet-office');
		expect((quiet!.metrics as JsonRecord).totalReports).toBe(0);
		expect((quiet!.metrics as JsonRecord).evidenceRate).toBe(0);
	});
});

describe('people institution + metrics', () => {
	it('detail resolves institution and aggregates matched reports', async () => {
		const res = await request(app).get('/api/v1/people/metrics-person');
		expect(res.status).toBe(200);
		const data = dataOf(res.body as JsonRecord);
		const institution = data.institution as JsonRecord;
		expect(institution.slug).toBe('metrics-office');
		expect(institution.nameBn).toBe('মেট্রিক্স অফিস');
		const metrics = data.metrics as JsonRecord;
		expect(metrics.totalReports).toBe(3);
		const money = metrics.money as JsonRecord;
		expect((money.requested as JsonRecord).total).toBe(1000);
		expect((money.paid as JsonRecord).total).toBe(3000);
		expect(money.median).toBe(2000);
		expect((data.reportsMeta as JsonRecord).total).toBe(3);
		expect((data.reportsMeta as JsonRecord).returned).toBe(3);
		const involved = data.institutionsInvolved as Array<JsonRecord>;
		expect(involved[0].slug).toBe('metrics-office');
		expect(involved[0].count).toBe(3);
	});

	it('list resolves institution and search matches institution name', async () => {
		const res = await request(app).get(
			`/api/v1/people?search=${encodeURIComponent('মেট্রিক্স অফিস')}`,
		);
		expect(res.status).toBe(200);
		const rows = res.body.data as Array<JsonRecord>;
		expect(rows.map((row) => row.slug)).toContain('metrics-person');
		const person = rows.find((row) => row.slug === 'metrics-person');
		expect((person!.institution as JsonRecord).slug).toBe('metrics-office');
	});
});

describe('statistics headline fixes', () => {
	it('30d: mentioned institutions, money split/average/median, daily trend', async () => {
		const res = await request(app).get('/api/v1/statistics?period=30d');
		expect(res.status).toBe(200);
		const data = dataOf(res.body as JsonRecord);
		const totals = data.totals as JsonRecord;
		expect(totals.reports).toBe(4);
		// Mentioned in filtered reports — not the whole registry,
		// and the explicitly-unknown institution does not count.
		expect(totals.institutions).toBe(2);
		expect(totals.mentionedInstitutions).toBe(2);
		expect(totals.registryInstitutions).toBe(2);
		expect(totals.reportedAmountBdt).toBe(5200);
		expect(totals.moneyReports).toBe(4);
		expect(totals.averageAmountBdt).toBe(1300);
		expect(totals.medianAmountBdt).toBe(850);
		expect(totals.moneyRequestedBdt).toBe(1700);
		expect(totals.moneyPaidBdt).toBe(3500);
		expect(totals.evidenceAttachedReports).toBe(3);
		expect(totals.publicEvidenceAttachedReports).toBe(1);
		// r1 and the unlinked r5 both carry a published response.
		expect(totals.respondedReports).toBe(2);
		expect(data.trendGranularity).toBe('day');
		const trend = data.trend as Array<JsonRecord>;
		expect(trend.length).toBeGreaterThanOrEqual(30);
		expect(
			trend.reduce((sum, bucket) => sum + (bucket.count as number), 0),
		).toBe(4);
		const previous = data.previousPeriod as JsonRecord;
		expect(previous.reports).toBe(0);
		const byInstitution = data.byInstitution as Array<JsonRecord>;
		const linked = byInstitution.find((row) => row.slug === 'metrics-office');
		expect(linked?.linked).toBe(true);
		expect(linked?.count).toBe(2);
		expect(
			byInstitution.find((row) => row.name === 'অজানা প্রতিষ্ঠান'),
		).toBeUndefined();
	});

	it('all time includes resolved; today trend is hourly and period-bound', async () => {
		const all = await request(app).get('/api/v1/statistics');
		const allData = dataOf(all.body as JsonRecord);
		const totals = allData.totals as JsonRecord;
		expect(totals.reports).toBe(6);
		expect(totals.publishedReports).toBe(5);
		expect(totals.resolvedReports).toBe(1);
		const byStatus = allData.byStatus as Array<JsonRecord>;
		expect(byStatus.find((r) => r.status === 'resolved')?.count).toBe(1);
		expect(allData.trendGranularity).toBe('month');
		expect(
			(allData.trend as Array<JsonRecord>).reduce(
				(sum, bucket) => sum + (bucket.count as number),
				0,
			),
		).toBe(6);

		const today = await request(app).get('/api/v1/statistics?period=today');
		const todayData = dataOf(today.body as JsonRecord);
		expect(todayData.trendGranularity).toBe('hour');
		expect((todayData.totals as JsonRecord).reports).toBe(1);
		expect(
			(todayData.trend as Array<JsonRecord>).reduce(
				(sum, bucket) => sum + (bucket.count as number),
				0,
			),
		).toBe(1);
	});
});

describe('area statistics tiles + unknown bucket', () => {
	it('canonical tiles carry money/verification; non-canonical reconciles', async () => {
		const res = await request(app).get('/api/v1/statistics/areas');
		expect(res.status).toBe(200);
		const data = dataOf(res.body as JsonRecord);
		expect(data.total).toBe(6);
		expect(data.canonicalTotal).toBe(3);
		expect(data.unknownTotal).toBe(3);
		const areas = data.areas as Array<JsonRecord>;
		expect(areas.filter((a) => a.isCanonical === true)).toHaveLength(19);
		expect(areas.reduce((sum, a) => sum + (a.total as number), 0)).toBe(
			data.total,
		);

		const kanthalbari = areas.find((a) => a.area === 'kanthalbari');
		expect(kanthalbari!.total).toBe(2);
		expect(kanthalbari!.verifiedCount).toBe(2);
		expect(kanthalbari!.totalAmount).toBe(4000);
		expect(kanthalbari!.evidenceAttachedCount).toBe(2);
		expect(kanthalbari!.publicEvidenceCount).toBe(1);
		expect(kanthalbari!.respondedCount).toBe(1);
		const money = kanthalbari!.money as JsonRecord;
		expect((money.requested as JsonRecord).total).toBe(1000);
		expect((money.paid as JsonRecord).total).toBe(3000);
		expect(kanthalbari!.topCategoryCount).toBe(1);
		expect(kanthalbari!.trend as Array<JsonRecord>).toHaveLength(6);

		const unknown = areas.find((a) => a.area === 'unknown');
		expect(unknown!.isCanonical).toBe(false);
		expect(unknown!.total).toBe(3);
		const raw = unknown!.rawAreas as Array<JsonRecord>;
		expect(raw.find((r) => r.area === 'shibchar-sadar')?.count).toBe(1);
		expect(raw.find((r) => r.area === 'unknown')?.count).toBe(2);
		expect((unknown!.byStatus as JsonRecord).resolved).toBe(1);
	});
});
