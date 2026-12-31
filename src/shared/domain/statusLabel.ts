/** Bengali label for a report status (shared by mail + timeline). */
const STATUS_LABELS: Record<string, string> = {
	received: 'জমা গৃহীত',
	submitted: 'জমা গৃহীত',
	needs_info: 'অতিরিক্ত তথ্য প্রয়োজন',
	under_review: 'পর্যালোচনা চলছে',
	awaiting_redaction: 'রিডাকশনের জন্য অপেক্ষারত',
	published: 'প্রকাশিত',
	rejected: 'প্রত্যাখ্যাত',
	archived: 'আর্কাইভড',
	removed: 'সরানো হয়েছে',
	resolved: 'সমাধান হয়েছে',
};

export const statusLabelBn = (status: string): string =>
	STATUS_LABELS[status] ?? status;
