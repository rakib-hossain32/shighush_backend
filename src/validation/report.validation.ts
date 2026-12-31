import { z } from 'zod';

/**
 * Backend-side report submission schema.
 *
 * Intentionally mirrors the frontend 
eportSubmitSchema from
 * shighush/lib/domain/schemas.ts — minus the consent fields
 * (truthAcknowledged, policyAcknowledged, contactReason) and
 * institutionSlug, which are either UI-only or set server-side.
 *
 * Keep these two in sync. Any change to the frontend schema that
 * affects the submitted payload MUST be reflected here.
 */

const REPORT_CATEGORIES = [
	'bribery',
	'extortion',
	'service_denial',
	'harassment',
	'abuse_of_power',
	'procurement_irregularity',
	'fraud',
	'other',
] as const;

const DATE_PRECISIONS = ['exact', 'approximate', 'month', 'year', 'unknown', 'month_only', 'year_only'] as const;

const MONEY_TYPES = ['requested', 'paid', 'unknown'] as const;

// All area slugs — must match the frontend geo list.
// Using z.string() with min(1) to avoid hardcoding the full list here;
// the frontend Zod schema validates against AREAS at submit time.
const areaSlug = z.string().trim().min(1, 'ঘটনার এলাকা বেছে নিন').max(100);

export const createReportSchema = z
	.object({
		title: z
			.string()
			.trim()
			.min(5, 'অভিযোগের শিরোনাম অন্তত ৫ অক্ষরে লিখুন')
			.max(200, 'শিরোনামটি ২০০ অক্ষরের মধ্যে রাখুন'),

		institutionName: z
			.string()
			.trim()
			.max(200, 'নামটি অনেক বড় হয়ে গেছে')
			.default(''),

		institutionNameUnknown: z.boolean().default(false),

		// Optional registry link hints; resolved server-side (id → slug →
		// exact unique name). Unknown values simply stay unlinked.
		institutionId: z.string().trim().max(40).optional(),
		institutionSlug: z.string().trim().max(100).optional(),
		institutionGroup: z.string().trim().max(100).optional(),

		category: z.enum(REPORT_CATEGORIES, {
			errorMap: () => ({ message: 'অভিযোগের ধরন বেছে নিন' }),
		}),

		area: areaSlug,

		officeName: z
			.string()
			.trim()
			.max(200)
			.refine(
				(value) => !value || /[\u0980-\u09FF]/.test(value),
				'শাখা / অফিসের নাম বাংলায় লিখুন',
			)
			.optional(),

		incidentDate: z
			.string()
			.min(1, 'ঘটনার তারিখ দিন')
			.refine(
				(v) => !Number.isNaN(new Date(v).getTime()),
				'তারিখটি বোঝা যাচ্ছে না',
			)
			.refine(
				(v) => new Date(v).getTime() <= Date.now(),
				'ভবিষ্যতের তারিখ দেওয়া যাবে না',
			)
			.refine(
				(v) => new Date(v).getTime() >= Date.UTC(2000, 0, 1),
				'তারিখটি সঠিক নয়',
			),

		incidentDatePrecision: z.enum(DATE_PRECISIONS).default('exact'),

		narrative: z
			.string()
			.trim()
			.min(40, 'ঘটনাটি অন্তত ৪০ অক্ষরে লিখুন')
			.max(5000, 'বিবরণটি ৫০০০ অক্ষরের মধ্যে রাখুন'),

		moneyAmount: z
			.number({ invalid_type_error: 'সংখ্যায় লিখুন' })
			.nonnegative('ঋণাত্মক অঙ্ক হতে পারে না')
			.max(100_000_000, 'অঙ্কটি অস্বাভাবিক বড়')
			.optional(),

		moneyType: z.enum(MONEY_TYPES).default('unknown'),

		officialFee: z.number().nonnegative().max(100_000_000).optional(),

		accusedName: z.string().trim().max(120).optional(),
		accusedDesignation: z.string().trim().max(120).optional(),

		serviceName: z.string().trim().max(200).optional(),
		referenceNumber: z.string().trim().max(80).optional(),

		enableAnonymousInbox: z.boolean().default(false),

		// Consent — mandatory, must be explicitly true.
		truthAcknowledged: z.literal(true, {
			errorMap: () => ({
				message: 'তথ্য সত্য বলে স্বীকার করতে হবে',
			}),
		}),
		policyAcknowledged: z.literal(true, {
			errorMap: () => ({
				message: 'নীতিমালা মেনে নিতে হবে',
			}),
		}),
		policyVersion: z.string().trim().max(20).optional(),
		// Frontend may send this UI field; accepted and ignored server-side.
		contactReason: z.string().trim().max(200).optional(),
	})
	.superRefine((value, ctx) => {
		if (!value.institutionNameUnknown && value.institutionName.length < 3) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ['institutionName'],
				message: 'প্রতিষ্ঠানের নাম লিখুন, অথবা নাম জানা নেই নির্বাচন করুন',
			});
		}
		// Amount without type is ambiguous
		if (value.moneyAmount !== undefined && value.moneyType === 'unknown') {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ['moneyType'],
				message: 'টাকা চাওয়া হয়েছে না দেওয়া হয়েছে, তা বেছে নিন',
			});
		}
		// Name without designation is not useful
		if (value.accusedName && !value.accusedDesignation) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ['accusedDesignation'],
				message: 'নাম দিলে পদবি বা দফতরও লিখুন',
			});
		}
	});

export type CreateReportInput = z.infer<typeof createReportSchema>;
