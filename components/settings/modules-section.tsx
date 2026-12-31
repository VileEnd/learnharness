"use client";
/**
 * Settings → Modules: what the home page's Continue button picks its units from
 * (core/units.ts). A module is a name, library documents in study order, active
 * or paused, and the day of its exam. The section is replace-whole, like every settings section.
 */

import { useEffect, useRef, useState } from "react";
import { ArrowDownIcon, ArrowUpIcon, XIcon } from "lucide-react";
import { MenuShell } from "@/components/menu-shell";
import { okJson } from "@/components/ok-json";
import { SearchMenuList } from "@/components/settings/search-menu-list";
import { dayKey, type DocumentSummary, type LearningModule, type LearningSettings } from "@/src/core";
import { CommitInput, SettingsMenuTrigger, Toggle } from "./controls.tsx";

type LibraryDocument = Pick<DocumentSummary, "id" | "title">;

const quietButton =
	"flex size-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent pointer-coarse:size-9";
const quietLink = "shrink-0 text-xs text-muted-foreground-70 underline-offset-2 hover:text-error hover:underline";

/** Move one entry up (-1) or down (+1); at the end of the list nothing moves. */
export function moveItem<T>(list: readonly T[], index: number, delta: -1 | 1): T[] {
	const next = [...list];
	const to = index + delta;
	if (to < 0 || to >= next.length) return next;
	[next[index], next[to]] = [next[to]!, next[index]!];
	return next;
}

export function ModulesSection(props: {
	learning: LearningSettings | undefined;
	onSectionChange: (next: LearningSettings) => Promise<void>;
}) {
	const [library, setLibrary] = useState<LibraryDocument[]>();
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		fetch("/api/documents")
			.then((res) => okJson<{ documents: DocumentSummary[] }>(res))
			.then((body) => setLibrary(body.documents))
			.catch(() => setFailed(true));
	}, []);
	return (
		<>
			{failed && <p role="alert" className="text-xs text-error">The document library could not be loaded.</p>}
			<ModulesEditor {...props} library={library} />
		</>
	);
}

/** The editor itself; `library` is undefined until it has loaded. */
export function ModulesEditor({ learning, onSectionChange, library }: {
	learning: LearningSettings | undefined;
	onSectionChange: (next: LearningSettings) => Promise<void>;
	library: readonly LibraryDocument[] | undefined;
}) {
	// The list on screen is ahead of the record while a write runs. Writes go out one after the
	// other, each with the whole list, so quick clicks can neither overtake nor undo each other.
	const [modules, setModules] = useState<LearningModule[]>(learning?.modules ?? []);
	const latest = useRef(modules);
	const writes = useRef(Promise.resolve());
	const [unsent, setUnsent] = useState(false);
	const save = (next: LearningModule[]) => {
		latest.current = next;
		setModules(next);
		writes.current = writes.current
			.then(() => onSectionChange({ modules: next }))
			.then(() => setUnsent(false), () => setUnsent(true)); // a refused write shows in the dialog itself
	};
	const change = (id: string, patch: (m: LearningModule) => Partial<LearningModule>) =>
		save(latest.current.map((m) => (m.id === id ? { ...m, ...patch(m) } : m)));

	return (
		<>
			{unsent && <p role="alert" className="text-xs text-error">The last change could not be saved. The next one sends the whole list again.</p>}
			{modules.length === 0 && (
				<p className="text-xs text-muted-foreground">No modules yet. Add one, then choose the documents you want to practise from.</p>
			)}
			{modules.map((module) => (
				<ModuleCard
					key={module.id}
					module={module}
					library={library}
					onChange={(patch) => change(module.id, patch)}
					onRemove={() => save(latest.current.filter((m) => m.id !== module.id))}
				/>
			))}
			<button
				type="button"
				data-testid="add-module"
				onClick={() => save([...latest.current, { id: crypto.randomUUID(), name: "New module", documents: [], active: true }])}
				className="self-start rounded-sm border border-border bg-background px-3 py-1.5 font-ui text-xs text-foreground transition-colors hover:border-muted-foreground/50 hover:bg-accent pointer-coarse:min-h-9"
			>
				Add module
			</button>
		</>
	);
}

function ModuleCard({ module, library, onChange, onRemove }: {
	module: LearningModule;
	library: readonly LibraryDocument[] | undefined;
	onChange: (patch: (m: LearningModule) => Partial<LearningModule>) => void;
	onRemove: () => void;
}) {
	const [confirming, setConfirming] = useState(false);
	const titleOf = (id: string) => {
		if (!library) return "…";
		return library.find((d) => d.id === id)?.title ?? "Not in the library anymore";
	};
	return (
		<div data-testid={`module-${module.id}`} className="flex flex-col gap-3 rounded-sm border border-border p-3">
			<div className="flex items-center gap-3">
				<CommitInput
					value={module.name}
					ariaLabel="Module name"
					testid={`module-name-${module.id}`}
					className="min-w-0 flex-1 sm:w-auto"
					onCommit={(name) => { if (name) onChange(() => ({ name })); }}
				/>
				<span className="w-12 text-right text-xs text-muted-foreground">{module.active ? "Active" : "Paused"}</span>
				<Toggle checked={module.active} label={`${module.name} active`} onChange={(active) => onChange(() => ({ active }))} />
			</div>
			<label className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
				Exam
				{/* Uncontrolled: typing a year passes through 0002, 0020 and 0202, which are not saved. */}
				<input
					type="date"
					defaultValue={module.examDate ?? ""}
					data-testid={`module-exam-${module.id}`}
					onChange={(e) => {
						const day = e.target.value;
						if (day === "" || day >= "2000") onChange(() => ({ examDate: day || undefined }));
					}}
					className="rounded-sm border border-border bg-background px-2 py-1 font-ui text-xs text-foreground pointer-coarse:min-h-9"
				/>
				{module.examDate !== undefined && module.examDate < dayKey(new Date()) && <span>Over, so Continue leaves this module out.</span>}
			</label>
			{module.documents.length > 0 && (
				<ol className="flex flex-col">
					{module.documents.map((id, i) => (
						<li key={id} className="flex items-center gap-1 text-sm">
							<span className="w-6 shrink-0 text-xs text-muted-foreground tabular-nums">{i + 1}.</span>
							<span className="line-clamp-2 min-w-0 flex-1">{titleOf(id)}</span>
							<button type="button" aria-label={`Move ${titleOf(id)} up`} disabled={i === 0} className={quietButton}
								onClick={() => onChange((m) => ({ documents: moveItem(m.documents, m.documents.indexOf(id), -1) }))}>
								<ArrowUpIcon aria-hidden="true" className="size-3.5" />
							</button>
							<button type="button" aria-label={`Move ${titleOf(id)} down`} disabled={i === module.documents.length - 1} className={quietButton}
								onClick={() => onChange((m) => ({ documents: moveItem(m.documents, m.documents.indexOf(id), 1) }))}>
								<ArrowDownIcon aria-hidden="true" className="size-3.5" />
							</button>
							<button type="button" aria-label={`Remove ${titleOf(id)}`} className={quietButton}
								onClick={() => onChange((m) => ({ documents: m.documents.filter((d) => d !== id) }))}>
								<XIcon aria-hidden="true" className="size-3.5" />
							</button>
						</li>
					))}
				</ol>
			)}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<DocumentPicker
					testid={`module-add-document-${module.id}`}
					documents={library?.filter((d) => !module.documents.includes(d.id))}
					onPick={(id) => onChange((m) => ({ documents: [...m.documents, id] }))}
				/>
				{confirming ? (
					<span className="flex items-center gap-2 text-xs text-error">
						Remove this module? Its documents and your progress stay.
						<button type="button" data-testid={`module-remove-yes-${module.id}`} onClick={onRemove} className="underline underline-offset-2">Remove</button>
						<button type="button" onClick={() => setConfirming(false)} className="text-muted-foreground underline underline-offset-2">Cancel</button>
					</span>
				) : (
					<button type="button" data-testid={`module-remove-${module.id}`} onClick={() => setConfirming(true)} className={quietLink}>Remove module</button>
				)}
			</div>
		</div>
	);
}

/** The library's remaining documents behind a search. Stays open, so a module's
 *  documents can be picked one after the other in study order. */
function DocumentPicker({ testid, documents, onPick }: {
	testid: string;
	documents: readonly LibraryDocument[] | undefined;
	onPick: (id: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (!open) return;
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target;
			if (!(target instanceof Element)) return;
			if (!target.closest('[data-testid="module-document-menu"]') && !triggerRef.current?.contains(target)) setOpen(false);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [open]);
	const closeOnEscape = (event: React.KeyboardEvent) => {
		if (event.key !== "Escape" || !open) return;
		event.preventDefault();
		event.stopPropagation();
		setOpen(false);
		triggerRef.current?.focus();
	};
	return (
		<>
			<SettingsMenuTrigger
				ref={triggerRef}
				value="Add document"
				data-testid={testid}
				aria-expanded={open}
				onKeyDown={closeOnEscape}
				onClick={() => setOpen((value) => !value)}
				className="pointer-coarse:h-9"
			/>
			{open && (
				<MenuShell
					anchorRef={triggerRef}
					testid="module-document-menu"
					preferredSide="down"
					align="left"
					menuClass="flex w-96 max-w-[calc(100vw-1rem)] flex-col rounded-xl border border-border bg-card p-2 text-xs shadow-xl"
				>
					<div onKeyDown={closeOnEscape}>
						<SearchMenuList
							items={documents}
							itemKey={(d) => d.id}
							searchTerms={(d) => [d.title]}
							compare={(a, b) => a.title.localeCompare(b.title, undefined, { numeric: true })}
							isSelected={() => false}
							onPick={(d) => onPick(d.id)}
							searchTestid="module-document-search"
							listTestid="module-document-list"
							optionTestid={(d) => `module-document-${d.id}`}
							ariaLabel="Search documents"
							placeholder="Search documents…"
							loading="Loading the library…"
							empty="No more documents match."
							renderItem={(d) => <span className="text-card-foreground">{d.title}</span>}
						/>
					</div>
				</MenuShell>
			)}
		</>
	);
}
