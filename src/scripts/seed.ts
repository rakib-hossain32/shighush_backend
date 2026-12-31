import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';
import { randomBytes } from 'crypto';
import { createHash } from 'crypto';
import {
	assertSeedEnvironmentAllowed,
	assertWipeConfirmed,
	readSeedAccount,
	requireSeedAdmin,
} from './seedGuard';
import User from '@/modules/users/user.model';
import Institution from '@/modules/institutions/institution.model';
import Report from '@/modules/reports/report.model';
import Counter from '@/modules/reports/counter.model';
import Person from '@/modules/people/person.model';
import Appeal from '@/modules/appeals/appeal.model';
import Flag from '@/modules/flags/flag.model';
import Evidence from '@/modules/evidence/evidence.model';
import InstitutionResponse from '@/modules/institutions/institutionResponse.model';
import { generateCaseId } from '@/shared/lib/caseId';

// Load environment variables
dotenv.config({ path: path.join(__dirname, '../../.env') });

const seedData = async () => {
	try {
		// Safety guards: no production seeding and no data wipe without
		// explicit environment confirmation; no default credentials.
		assertSeedEnvironmentAllowed();
		assertWipeConfirmed();
		const adminAccount = requireSeedAdmin();
		const moderatorAccount = readSeedAccount('MODERATOR', 'Moderator');

		// Connect to MongoDB
		const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/shighush';
		await mongoose.connect(mongoUri);
		console.log('✅ Connected to MongoDB');

		// Clear existing data
		console.log('🗑️  Clearing existing data...');
		await Promise.all([
			User.deleteMany({}),
			Institution.deleteMany({}),
			Report.deleteMany({}),
			Person.deleteMany({}),
			Appeal.deleteMany({}),
			Flag.deleteMany({}),
			Evidence.deleteMany({}),
			InstitutionResponse.deleteMany({}),
			Counter.deleteMany({}),
		]);

		// Create Admin user from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD
		console.log('👤 Creating admin user...');
		const admin = await User.create({
			name: adminAccount.name,
			email: adminAccount.email,
			password: adminAccount.password,
			role: 'Admin',
		});
		console.log(`✅ Admin created: ${admin.email}`);

		// Create Moderator user only when SEED_MODERATOR_* are set.
		// Sample reports are assigned to the moderator when present,
		// otherwise to the admin.
		let assigneeId = admin._id;
		if (moderatorAccount) {
			console.log('👤 Creating moderator user...');
			const moderator = await User.create({
				name: moderatorAccount.name,
				email: moderatorAccount.email,
				password: moderatorAccount.password,
				role: 'Moderator',
			});
			assigneeId = moderator._id;
			console.log(`✅ Moderator created: ${moderator.email}`);
		} else {
			console.log(
				'ℹ️  SEED_MODERATOR_EMAIL/PASSWORD not set — moderator not created.',
			);
		}

		// Create Institutions
		console.log('🏢 Creating institutions...');
		const institutions = await Institution.insertMany([
			{
				slug: 'shibchar-upazila-parishad',
				nameBn: 'শিবচর উপজেলা পরিষদ',
				nameEn: 'Shibchar Upazila Parishad',
				category: 'local_government',
				type: 'upazila',
				area: 'shibchar-sadar',
				address: 'শিবচর সদর, মাদারীপুর',
				description: 'শিবচর উপজেলা পরিষদের প্রশাসনিক অফিস',
				reportCount: 0,
				verifiedReportCount: 0,
			},
			{
				slug: 'shibchar-health-complex',
				nameBn: 'শিবচর উপজেলা স্বাস্থ্য কমপ্লেক্স',
				nameEn: 'Shibchar Upazila Health Complex',
				category: 'health',
				type: 'hospital',
				area: 'shibchar-sadar',
				address: 'শিবচর সদর, মাদারীপুর',
				description: 'শিবচর উপজেলার প্রধান স্বাস্থ্য সেবা কেন্দ্র',
				reportCount: 0,
				verifiedReportCount: 0,
			},
			{
				slug: 'shibchar-land-office',
				nameBn: 'সহকারী কমিশনার (ভূমি) অফিস, শিবচর',
				nameEn: 'Assistant Commissioner (Land) Office, Shibchar',
				category: 'land_administration',
				type: 'ac_land_office',
				area: 'shibchar-sadar',
				address: 'শিবচর সদর, মাদারীপুর',
				description: 'শিবচর উপজেলা ভূমি প্রশাসন অফিস',
				reportCount: 0,
				verifiedReportCount: 0,
			},
			{
				slug: 'shibchar-police-station',
				nameBn: 'শিবচর থানা',
				nameEn: 'Shibchar Police Station',
				category: 'law_enforcement',
				type: 'police_station',
				area: 'shibchar-sadar',
				address: 'শিবচর সদর, মাদারীপুর',
				description: 'শিবচর থানা - আইন-শৃঙ্খলা রক্ষায় নিয়োজিত',
				reportCount: 0,
				verifiedReportCount: 0,
			},
			{
				slug: 'shibchar-municipality',
				nameBn: 'শিবচর পৌরসভা',
				nameEn: 'Shibchar Municipality',
				category: 'local_government',
				type: 'municipality',
				area: 'shibchar-sadar',
				address: 'শিবচর পৌরসভা, মাদারীপুর',
				description: 'শিবচর পৌরসভা প্রশাসন - নাগরিক সেবা প্রদান',
				reportCount: 0,
				verifiedReportCount: 0,
			},
			{
				slug: 'bandarkhola-union-parishad',
				nameBn: 'বন্দরখোলা ইউনিয়ন পরিষদ',
				nameEn: 'Bandarkhola Union Parishad',
				category: 'local_government',
				type: 'union_parishad',
				area: 'bandarkhola',
				address: 'বন্দরখোলা, শিবচর, মাদারীপুর',
				description: 'বন্দরখোলা ইউনিয়ন পরিষদ অফিস',
				reportCount: 0,
				verifiedReportCount: 0,
			},
		]);
		console.log(`✅ Created ${institutions.length} institutions`);

		// Create sample Reports with variety of statuses and PII
		console.log('📄 Creating sample reports...');
		const now = new Date();
		const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
		const fiveDaysAgo = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000);
		const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
		const tenDaysAgo = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
		const fifteenDaysAgo = new Date(now.getTime() - 15 * 24 * 60 * 60 * 1000);

		const reports = await Report.insertMany([
			// Report 1: Published with verification
			{
				caseId: generateCaseId(1),
				secretTokenHash: createHash('sha256')
					.update(randomBytes(32).toString('hex'))
					.digest('hex'),
				title: 'ট্রেড লাইসেন্স নবায়নে অতিরিক্ত ফি দাবির অভিযোগ',
				summary: 'উপজেলা পরিষদে ট্রেড লাইসেন্স নবায়নের জন্য নির্ধারিত ফি ৫০০ টাকার বদলে ২০০০ টাকা দাবি করা হয়েছে।',
				category: 'bribery',
				institutionId: institutions[0]._id,
				institutionName: institutions[0].nameBn,
				area: 'shibchar-sadar',
				officeName: 'শিবচর উপজেলা পরিষদ',
				narrative: 'ট্রেড লাইসেন্স নবায়নের জন্য নির্ধারিত ফি ৫০০ টাকা হলেও কর্মকর্তা ২০০০ টাকা দাবি করেছেন। তিনি বলেছেন এটা না দিলে ফাইল আটকে থাকবে।',
				incidentDate: tenDaysAgo,
				incidentDatePrecision: 'exact',
				moneyAmount: 2000,
				moneyType: 'requested',
				officialFee: 500,
				accusedDesignation: 'সহকারী কর্মকর্তা',
				serviceName: 'ট্রেড লাইসেন্স নবায়ন',
				status: 'published',
				verificationLevel: 'evidence_attached',
				publishedAt: sevenDaysAgo,
				reviewedBy: assigneeId,
				piiFindings: [],
				enableAnonymousInbox: true,
			},

			// Report 2: Under review with PII findings
			{
				caseId: generateCaseId(2),
				secretTokenHash: createHash('sha256')
					.update(randomBytes(32).toString('hex'))
					.digest('hex'),
				title: 'জরুরি বিভাগে চিকিৎসাসেবা পেতে অনাকাঙ্ক্ষিত বিলম্ব',
				summary: 'জরুরি বিভাগে রোগী নিয়ে যাওয়ার পর ৩ ঘণ্টা অপেক্ষা করতে হয়। কোনো জরুরি সেবা প্রদান করা হয়নি।',
				category: 'service_denial',
				institutionId: institutions[1]._id,
				institutionName: institutions[1].nameBn,
				area: 'shibchar-sadar',
				officeName: 'শিবচর স্বাস্থ্য কমপ্লেক্স',
				narrative: 'জরুরি বিভাগে রোগী নিয়ে গেলেও ডাক্তার দেখতে ৩ ঘণ্টা অপেক্ষা করতে হয়েছে। (নমুনা তথ্য: রোগীর ব্যক্তিগত তথ্য এখানে রিডাক্ট করা অবস্থায় দেখানো হয়েছে।)',
				incidentDate: fiveDaysAgo,
				incidentDatePrecision: 'exact',
				accusedDesignation: 'চিকিৎসক',
				status: 'under_review',
				verificationLevel: 'unverified',
				reviewedBy: assigneeId,
				piiFindings: ['মোবাইল নম্বর', 'জাতীয় পরিচয়পত্র (NID) নম্বর'],
				enableAnonymousInbox: false,
			},

			// Report 3: Received (pending review) with PII
			{
				caseId: generateCaseId(3),
				secretTokenHash: createHash('sha256')
					.update(randomBytes(32).toString('hex'))
					.digest('hex'),
				title: 'জমির দলিল সংশোধনে সার্ভেয়ারের অনৈতিক অর্থ দাবি',
				summary: 'সহকারী কমিশনার (ভূমি) অফিসে দলিল সংশোধনের জন্য অতিরিক্ত ৫,০০০ টাকা দাবি করা হয়।',
				category: 'extortion',
				institutionId: institutions[2]._id,
				institutionName: institutions[2].nameBn,
				area: 'shibchar-sadar',
				officeName: 'সহকারী কমিশনার (ভূমি) অফিস',
				narrative: 'জমির দলিল সংশোধনের জন্য স্বাভাবিক ফি ছাড়াও অতিরিক্ত ৫০০০ টাকা চাওয়া হয়েছে। (নমুনা তথ্য: আবেদনকারীর ব্যক্তিগত তথ্য রিডাক্ট করা।)',
				incidentDate: threeDaysAgo,
				incidentDatePrecision: 'approximate',
				moneyAmount: 5000,
				moneyType: 'requested',
				accusedDesignation: 'সার্ভেয়ার',
				serviceName: 'দলিল সংশোধন',
				status: 'received',
				verificationLevel: 'unverified',
				piiFindings: ['মোবাইল নম্বর'],
				enableAnonymousInbox: true,
			},

			// Report 4: Published - harassment case
			{
				caseId: generateCaseId(4),
				secretTokenHash: createHash('sha256')
					.update(randomBytes(32).toString('hex'))
					.digest('hex'),
				title: 'সাধারণ ডায়েরি (জিডি) করতে গিয়ে অসৌজন্যমূলক আচরণের শিকার',
				summary: 'থানায় সাধারণ ডায়েরি করতে গেলে দায়িত্বপ্রাপ্ত কর্মকর্তা অসহযোগিতা ও দুর্ব্যবহার করেন।',
				category: 'harassment',
				institutionId: institutions[3]._id,
				institutionName: institutions[3].nameBn,
				area: 'shibchar-sadar',
				officeName: 'শিবচর থানা',
				narrative: 'থানায় সাধারণ ডায়েরি করতে গিয়ে কর্মকর্তার অসৌজন্যমূলক আচরণের শিকার হয়েছি। কোনো সাহায্য না করেই বিরক্ত করা হয়েছে।',
				incidentDate: sevenDaysAgo,
				incidentDatePrecision: 'exact',
				accusedDesignation: 'অফিসার-ইন-চার্জ (ওসি)',
				serviceName: 'সাধারণ ডায়েরি',
				status: 'published',
				verificationLevel: 'corroborated',
				publishedAt: fiveDaysAgo,
				reviewedBy: admin._id,
				piiFindings: [],
				enableAnonymousInbox: false,
			},

			// Report 5: Awaiting redaction with multiple PII
			{
				caseId: generateCaseId(5),
				secretTokenHash: createHash('sha256')
					.update(randomBytes(32).toString('hex'))
					.digest('hex'),
				title: 'পৌরসভায় ট্রেড লাইসেন্স প্রদানে কর্মকর্তার ঘুষ দাবি',
				summary: 'পৌরসভার ট্রেড লাইসেন্স ইস্যুর জন্য আবেদনকারীর নিকট ১০,০০০ টাকা ঘুষ দাবি করা হয়েছে।',
				category: 'abuse_of_power',
				institutionId: institutions[4]._id,
				institutionName: institutions[4].nameBn,
				area: 'shibchar-sadar',
				officeName: 'শিবচর পৌরসভা',
				narrative: 'ট্রেড লাইসেন্সের জন্য আবেদন করেছিলাম। পৌর কর্মকর্তা আমার কাছে ১০,০০০ টাকা চেয়েছেন। তিনি বলেছেন না দিলে লাইসেন্স হবে না। (নমুনা তথ্য: ব্যক্তিগত তথ্য রিডাক্ট করা।)',
				incidentDate: threeDaysAgo,
				incidentDatePrecision: 'exact',
				moneyAmount: 10000,
				moneyType: 'requested',
				accusedName: 'নমুনা কর্মকর্তা',
				accusedDesignation: 'পৌর কর্মকর্তা',
				serviceName: 'ট্রেড লাইসেন্স',
				status: 'awaiting_redaction',
				verificationLevel: 'unverified',
				reviewedBy: assigneeId,
				piiFindings: ['মোবাইল নম্বর', 'জাতীয় পরিচয়পত্র (NID) নম্বর', 'ইমেইল ঠিকানা'],
				enableAnonymousInbox: true,
			},

			// Report 6: Under review - simple case
			{
				caseId: generateCaseId(6),
				secretTokenHash: createHash('sha256')
					.update(randomBytes(32).toString('hex'))
					.digest('hex'),
				title: 'ভিজিডি কার্ড তালিকাভুক্তিতে অনিয়ম ও অর্থ দাবি',
				summary: 'ইউনিয়ন পরিষদে দুস্থদের জন্য নির্ধারিত ভিজিডি কার্ডের জন্য ৩,০০০ টাকা দাবি করা হয়েছে।',
				category: 'fraud',
				institutionId: institutions[5]._id,
				institutionName: institutions[5].nameBn,
				area: 'bandarkhola',
				officeName: 'বন্দরখোলা ইউনিয়ন পরিষদ',
				narrative: 'ভিজিডি কার্ডের জন্য আবেদন করেছিলাম কিন্তু মেম্বার সাহেব বলেছেন ৩০০০ টাকা দিতে হবে। এটা একটা সরকারি সহায়তা প্রোগ্রাম, এখানে টাকা লাগার কথা নয়।',
				incidentDate: fiveDaysAgo,
				incidentDatePrecision: 'month_only',
				moneyAmount: 3000,
				moneyType: 'requested',
				accusedDesignation: 'ইউনিয়ন পরিষদ মেম্বার',
				serviceName: 'ভিজিডি কার্ড',
				status: 'under_review',
				verificationLevel: 'unverified',
				reviewedBy: assigneeId,
				piiFindings: [],
				enableAnonymousInbox: true,
			},

			// Report 7: Received with PII
			{
				caseId: generateCaseId(7),
				secretTokenHash: createHash('sha256')
					.update(randomBytes(32).toString('hex'))
					.digest('hex'),
				title: 'রাস্তা নির্মাণ টেন্ডারে অনিয়ম ও অস্বচ্ছতার অভিযোগ',
				summary: 'উপজেলা পরিষদের রাস্তা সংস্কারের টেন্ডারে সর্বনিম্ন দরদাতা হওয়া সত্ত্বেও কাজ না দেওয়ার অভিযোগ।',
				category: 'procurement_irregularity',
				institutionId: institutions[0]._id,
				institutionName: institutions[0].nameBn,
				area: 'shibchar-sadar',
				officeName: 'শিবচর উপজেলা পরিষদ',
				narrative: 'রাস্তা নির্মাণের টেন্ডারে অনিয়ম হয়েছে। সর্বনিম্ন দরদাতা ঠিকাদার কাজ পাননি। (নমুনা তথ্য: ব্যক্তিগত তথ্য রিডাক্ট করা।)',
				incidentDate: now,
				incidentDatePrecision: 'exact',
				serviceName: 'রাস্তা নির্মাণ টেন্ডার',
				status: 'received',
				verificationLevel: 'unverified',
				piiFindings: ['জাতীয় পরিচয়পত্র (NID) নম্বর', 'মোবাইল নম্বর'],
				enableAnonymousInbox: false,
			},

			// Report 8: Published - old case
			{
				caseId: generateCaseId(8),
				secretTokenHash: createHash('sha256')
					.update(randomBytes(32).toString('hex'))
					.digest('hex'),
				title: 'হাসপাতালে সরকারি ঔষধ প্রদানে অর্থ আদায়ের অভিযোগ',
				summary: 'উপজেলা স্বাস্থ্য কমপ্লেক্সে বিনামূল্যে সরবরাহের ঔষধ দেওয়ার জন্য নার্স টাকা নিয়েছেন।',
				category: 'bribery',
				institutionId: institutions[1]._id,
				institutionName: institutions[1].nameBn,
				area: 'shibchar-sadar',
				officeName: 'শিবচর স্বাস্থ্য কমপ্লেক্স',
				narrative: 'ঔষধ কিনতে নির্দেশনা দেওয়ার জন্য নার্স ১০০ টাকা নিয়েছেন। এটা সরকারি হাসপাতাল, এখানে কোনো সেবার জন্য টাকা নেওয়া উচিত নয়।',
				incidentDate: fifteenDaysAgo,
				incidentDatePrecision: 'approximate',
				moneyAmount: 100,
				moneyType: 'paid',
				accusedDesignation: 'নার্স',
				serviceName: 'চিকিৎসা সেবা',
				status: 'published',
				verificationLevel: 'evidence_attached',
				publishedAt: tenDaysAgo,
				reviewedBy: admin._id,
				piiFindings: [],
				enableAnonymousInbox: false,
			},
		]);
		// Consent record, assignment and status history for sample reports,
		// matching what the real submission/moderation flow records.
		await Report.updateMany(
			{},
			{
				$set: {
					consent: {
						truthAcknowledged: true,
						policyAcknowledged: true,
						acknowledgedAt: now,
					},
					assignedTo: assigneeId,
				},
			},
		);
		for (const report of reports) {
			await Report.updateOne(
				{ _id: report._id },
				{
					$set: {
						statusHistory: [
							{
								status: 'received',
								note: 'অভিযোগ নথিভুক্ত হয়েছে',
								source: 'seed',
								at: report.incidentDate,
							},
							...(report.status !== 'received'
								? [
										{
											status: report.status,
											source: 'seed',
											at: report.publishedAt ?? now,
										},
									]
								: []),
						],
					},
				},
			);
		}
		// Case-ID counter continues after the seeded শি-০০০৮.
		await Counter.create({ key: 'case_id', seq: reports.length });
		console.log(`✅ Created ${reports.length} sample reports`);

		// Update institution report counts
		console.log('📊 Updating institution metrics...');
		for (const institution of institutions) {
			const count = await Report.countDocuments({
				institutionId: institution._id,
				status: 'published',
			});
			const verifiedCount = await Report.countDocuments({
				institutionId: institution._id,
				status: 'published',
				verificationLevel: { $ne: 'unverified' },
			});
			institution.reportCount = count;
			institution.verifiedReportCount = verifiedCount;
			await institution.save();
		}
		console.log('✅ Institution metrics updated');

		console.log('\n✅ Seed completed successfully!');
		console.log('\n📋 Login with the SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD you configured.');
		console.log('\n📊 Data Summary:');
		console.log(`   ${institutions.length} Institutions created`);
		console.log(`   ${reports.length} Reports created`);
		console.log(`   - ${reports.filter(r => r.status === 'published').length} Published`);
		console.log(`   - ${reports.filter(r => r.status === 'under_review').length} Under Review`);
		console.log(`   - ${reports.filter(r => r.status === 'received').length} Received (Pending)`);
		console.log(`   - ${reports.filter(r => r.status === 'awaiting_redaction').length} Awaiting Redaction`);
		console.log(`   - ${reports.filter(r => r.piiFindings.length > 0).length} Reports with PII findings`);
		console.log('\n🚀 You can now start the server and login!');
		console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

		process.exit(0);
	} catch (error) {
		console.error('❌ Seed failed:', error);
		process.exit(1);
	}
};

seedData();
