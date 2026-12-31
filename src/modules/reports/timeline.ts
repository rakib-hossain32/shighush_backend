import { statusLabelBn } from '@/shared/domain/statusLabel';

/**
 * Timeline built from REAL events only: the report's statusHistory
 * (appended on every status change) plus, for reports created before
 * statusHistory existed, the two timestamps the record itself proves
 * (createdAt = submitted, publishedAt = published). No invented events,
 * no invented dates.
 */

export interface TimelineEntry {
	id: string;
	status: string;
	note: string;
	at: string;
}

interface ReportLike {
	status: string;
	createdAt?: Date;
	publishedAt?: Date;
	statusHistory?: Array<{
		status: string;
		note?: string;
		source?: string;
		at?: Date;
		_id?: unknown;
	}>;
}

/** Statuses safe to show on the public report page. */
const PUBLIC_STATUSES = new Set(['submitted', 'received', 'published', 'removed']);

export function buildTimeline(
	report: ReportLike,
	scope: 'public' | 'track',
): TimelineEntry[] {
	const history = (report.statusHistory ?? [])
		.filter((entry) => entry.at)
		.map((entry, index) => ({
			id: String(entry._id ?? `h-${index}`),
			status: entry.status,
			note: entry.note?.trim() || statusLabelBn(entry.status),
			at: new Date(entry.at as Date).toISOString(),
		}));

	const entries: TimelineEntry[] =
		history.length > 0
			? history
			: [
					...(report.createdAt
						? [
								{
									id: 'submitted',
									status: 'submitted',
									note: 'অভিযোগ নথিভুক্ত হয়েছে',
									at: new Date(report.createdAt).toISOString(),
								},
							]
						: []),
					...(report.publishedAt
						? [
								{
									id: 'published',
									status: 'published',
									note: 'যাচাই করে প্রকাশ করা হয়েছে',
									at: new Date(report.publishedAt).toISOString(),
								},
							]
						: []),
				];

	const visible =
		scope === 'public'
			? entries.filter((entry) => PUBLIC_STATUSES.has(entry.status))
			: entries;
	return visible.sort((a, b) => a.at.localeCompare(b.at));
}

/** Append a status event to a report document (caller saves). */
export function recordStatusEvent(
	report: {
		statusHistory?: Array<Record<string, unknown>>;
	},
	status: string,
	options: { note?: string; source?: string; actorId?: string } = {},
): void {
	if (!Array.isArray(report.statusHistory)) report.statusHistory = [];
	report.statusHistory.push({
		status,
		note: options.note,
		source: options.source,
		actorId: options.actorId,
		at: new Date(),
	});
}
