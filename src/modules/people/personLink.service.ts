import { Types } from 'mongoose';
import Person from '@/modules/people/person.model';
import Report from '@/modules/reports/report.model';
import { escapeRegExp } from '@/shared/lib/pagination';
import { normaliseName } from '@/modules/institutions/institutionLink.service';

/**
 * Person ↔ report matching and counters.
 *
 * Matching used to be an exact string equality on accusedName, so a
 * double space or an honorific silently broke the link. Now names are
 * normalised (NFC, zero-width removal, punctuation, whitespace,
 * case) and common Bengali honorific prefixes are ignored, while a
 * conflicting designation still separates two different people who
 * share a name.
 *
 * Counters are published-only (reportCount) and published+verified
 * (verifiedCount), recomputed when a report is published/removed/etc.
 * and when a person is created or their visibility changes.
 */

const HONORIFIC_PREFIXES = ['জনাব', 'জনাবা', 'মোঃ', 'মো.', 'মিসেস', 'মিস্টার', 'ডাঃ', 'ডা.'];

export function normalisePersonName(value: string | undefined | null): string {
	let name = normaliseName((value ?? '').normalize('NFC'))
		.replace(/[\u200B-\u200D\uFEFF]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	for (const prefix of HONORIFIC_PREFIXES) {
		if (name.startsWith(`${prefix} `)) {
			name = name.slice(prefix.length).trim();
			break;
		}
	}
	return name;
}

export function personNamesMatch(
	a: string | undefined | null,
	b: string | undefined | null,
): boolean {
	const left = normalisePersonName(a);
	const right = normalisePersonName(b);
	return left.length > 0 && left === right;
}

interface PersonLike {
	_id: Types.ObjectId | string;
	name: string;
	designation?: string;
}

/** Candidate reports for a person, designation-checked in memory. */
async function matchingReports(
	person: PersonLike,
	filter: Record<string, unknown>,
	limit = 500,
) {
	const tokens = normalisePersonName(person.name).split(' ').filter(Boolean);
	if (tokens.length === 0) return [];
	// Flexible-whitespace exact-name pattern; honorific prefix optional.
	const pattern = `^\\s*(?:(?:${HONORIFIC_PREFIXES.map(escapeRegExp).join('|')})\\s+)?${tokens
		.map(escapeRegExp)
		.join('\\s+')}\\s*$`;
	const candidates = await Report.find({
		...filter,
		accusedName: { $regex: pattern, $options: 'i' },
	})
		.sort({ incidentDate: -1 })
		.limit(limit)
		.select(
			'caseId category institutionName incidentDate verificationLevel status accusedName accusedDesignation',
		)
		.lean();
	return candidates.filter((report) => {
		if (!personNamesMatch(report.accusedName, person.name)) return false;
		// Same name + conflicting designation = probably a different person.
		if (
			person.designation &&
			report.accusedDesignation &&
			normalisePersonName(person.designation) !==
				normalisePersonName(report.accusedDesignation)
		) {
			return false;
		}
		return true;
	});
}

export async function findPersonReports(
	person: PersonLike,
	filter: Record<string, unknown>,
	limit = 20,
) {
	const rows = await matchingReports(person, filter, 500);
	// accusedName/accusedDesignation are matching inputs only — they
	// must never leave the API in a report payload (the person's own
	// registry record is the approved public disclosure).
	return rows.slice(0, limit).map((row) => {
		const { accusedName: _accusedName, accusedDesignation: _accusedDesignation, ...rest } =
			row as typeof row & {
				accusedName?: string;
				accusedDesignation?: string;
			};
		void _accusedName;
		void _accusedDesignation;
		return rest;
	});
}

/** Recompute stored counters from published matching reports. */
export async function recomputePersonCounts(
	personId: Types.ObjectId | string,
): Promise<void> {
	const person = await Person.findById(personId).select('name designation').lean();
	if (!person) return;
	const published = await matchingReports(person, { status: 'published' }, 1000);
	await Person.updateOne(
		{ _id: person._id },
		{
			$set: {
				reportCount: published.length,
				verifiedCount: published.filter(
					(report) => report.verificationLevel !== 'unverified',
				).length,
			},
		},
	);
}

/**
 * After a report status change, refresh counters for any registry
 * person whose name matches the report's accusedName.
 */
export async function recomputePersonCountsForAccusedName(
	accusedName: string | undefined | null,
): Promise<void> {
	if (!accusedName?.trim()) return;
	const people = await Person.find().select('_id name designation').limit(1000).lean();
	const matches = people.filter((person) =>
		personNamesMatch(person.name, accusedName),
	);
	await Promise.all(matches.map((person) => recomputePersonCounts(person._id)));
}
