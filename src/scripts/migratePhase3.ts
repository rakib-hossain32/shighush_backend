import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';
import Appeal from '@/modules/appeals/appeal.model';
import Flag from '@/modules/flags/flag.model';
import Report from '@/modules/reports/report.model';
import User from '@/modules/users/user.model';
import Person from '@/modules/people/person.model';
import Counter from '@/modules/reports/counter.model';
import { parseCaseId } from '@/shared/lib/caseId';

/**
 * Phase 3 one-time migration (safe to re-run):
 *  1. Drop the old appeal partial-unique index keyed on {reportId,status}
 *     (it allowed one received + one in_review appeal simultaneously)
 *     and create the corrected {reportId} partial-unique index.
 *  2. Sync indexes for Appeal/Flag/Report/User/Person.
 *  3. Backfill User.isActive/tokenVersion defaults on legacy documents.
 *  4. Seed the case_id counter past the highest existing caseId.
 *  5. Recompute Person counters from published matching reports.
 * Legacy reports have no consent record and none is fabricated here.
 */
dotenv.config({ path: path.join(__dirname, '../../.env'), quiet: true });

async function main(): Promise<void> {
	const mongoUri =
		process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/shighush';
	await mongoose.connect(mongoUri);
	console.log('Connected to MongoDB');

	const appealIndexes = await Appeal.collection.indexes();
	for (const index of appealIndexes) {
		const keys = Object.keys(index.key ?? {});
		if (
			index.name === 'one_active_appeal_per_report' ||
			(index.unique && keys.includes('reportId') && keys.includes('status'))
		) {
			console.log(`Dropping old appeal index: ${index.name}`);
			await Appeal.collection.dropIndex(index.name as string);
		}
	}

	await Promise.all([
		Appeal.syncIndexes(),
		Flag.syncIndexes(),
		Report.syncIndexes(),
		User.syncIndexes(),
		Person.syncIndexes(),
	]);
	console.log('Indexes synced');

	const userBackfill = await User.updateMany(
		{
			$or: [
				{ isActive: { $exists: false } },
				{ tokenVersion: { $exists: false } },
			],
		},
		[
			{
				$set: {
					isActive: { $ifNull: ['$isActive', true] },
					tokenVersion: { $ifNull: ['$tokenVersion', 0] },
				},
			},
		],
	);
	console.log(`User defaults backfilled: ${userBackfill.modifiedCount}`);

	const reports = await Report.find().select('caseId').lean();
	const maxCaseSeq = reports.reduce(
		(max, report) => Math.max(max, parseCaseId(report.caseId ?? '')),
		0,
	);
	const counter = await Counter.findOne({ key: 'case_id' }).lean();
	if (!counter || counter.seq < maxCaseSeq) {
		await Counter.updateOne(
			{ key: 'case_id' },
			{ $set: { seq: maxCaseSeq } },
			{ upsert: true },
		);
		console.log(`case_id counter set to ${maxCaseSeq}`);
	} else {
		console.log(`case_id counter already at ${counter.seq}`);
	}

	const { recomputePersonCounts } = await import(
		'@/modules/people/personLink.service'
	);
	const people = await Person.find().select('_id').lean();
	for (const person of people) {
		await recomputePersonCounts(person._id);
	}
	console.log(`Person counters recomputed: ${people.length}`);

	await mongoose.disconnect();
	console.log('Phase 3 migration complete');
}

main().catch((err: unknown) => {
	console.error(
		'Phase 3 migration failed:',
		err instanceof Error ? err.message : err,
	);
	process.exitCode = 1;
});
