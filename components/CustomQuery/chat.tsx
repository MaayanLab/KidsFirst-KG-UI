'use client'
import { useState, useRef, useEffect, FormEvent, KeyboardEvent } from "react"
import dynamic from "next/dynamic"
import { useSearchParams } from "next/navigation"
import {
	Alert, Box, Button, Card, CardContent, Chip, CircularProgress, Grid, IconButton,
	Stack, TextField, Tooltip, Typography, ToggleButton, ToggleButtonGroup,
} from "@mui/material"
import { DataGrid, GridColDef } from "@mui/x-data-grid"
import SendIcon from "@mui/icons-material/Send"
import ContentCopyIcon from "@mui/icons-material/ContentCopy"
import DeleteSweepIcon from "@mui/icons-material/DeleteSweep"
import DownloadIcon from "@mui/icons-material/Download"
import fileDownload from "js-file-download"
import { SectionLabel } from "../misc/ui"
import type { ChatResult } from "@/app/api/custom_query/helper"

const Cytoscape = dynamic(() => import("../Cytoscape"), { ssr: false, loading: () => <CircularProgress /> })

const HISTORY_TURNS = 6

type Turn = { question: string, result?: ChatResult, error?: string }

// Graph values come back as {_labels: [...], ...props} (nodes) or {_type, ...props} (relationships)
const format_cell = (v: any): string => {
	if (v === null || v === undefined) return ""
	if (Array.isArray(v)) return v.map(format_cell).join(", ")
	if (typeof v === "object") {
		if (v._labels) return `${v.label ?? v.id ?? ""} (${v._labels.join(":")})`
		if (v._type) return `:${v._type}`
		return JSON.stringify(v)
	}
	return String(v)
}

const to_tsv = (columns: string[], rows: Array<{ [key: string]: any }>) => [
	columns.join("\t"),
	...rows.map(r => columns.map(c => format_cell(r[c]).replace(/[\t\n]/g, " ")).join("\t")),
].join("\n")

const Status = ({ result }: { result: ChatResult }) => {
	if (result.refused) return <Chip size="small" color="warning" label={result.refusal === "read_only" ? "read-only" : "not in graph"} />
	const chips = [
		<Chip key="v" size="small" color={result.valid ? "success" : "error"} label={result.valid ? "valid" : "invalid"} />,
		<Chip key="a" size="small" variant="outlined" label={`${result.attempts} attempt${result.attempts === 1 ? "" : "s"}`} />,
	]
	if (result.row_count !== null) chips.push(<Chip key="r" size="small" variant="outlined" label={`${result.row_count} row${result.row_count === 1 ? "" : "s"}`} />)
	if (result.zero_row_retry) chips.push(<Chip key="z" size="small" variant="outlined" label="re-checked after 0 rows" />)
	chips.push(<Chip key="t" size="small" variant="outlined" label={`LLM ${result.llm_seconds}s · DB ${result.db_seconds}s`} />)
	return <Stack direction="row" flexWrap="wrap" useFlexGap spacing={0.5}>{chips}</Stack>
}

const CypherBlock = ({ cypher }: { cypher: string }) => (
	<Box sx={{ position: "relative" }}>
		<Box component="pre" sx={{
			margin: 0, padding: 1.5, paddingRight: 5, borderRadius: "8px", whiteSpace: "pre-wrap", wordBreak: "break-word",
			backgroundColor: "paperGray.main", border: 1, borderColor: "divider",
			fontSize: 13, lineHeight: 1.5, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
		}}>{cypher}</Box>
		<Tooltip title="Copy Cypher">
			<IconButton size="small" sx={{ position: "absolute", top: 4, right: 4 }}
				onClick={() => navigator.clipboard?.writeText(cypher)}>
				<ContentCopyIcon fontSize="inherit" />
			</IconButton>
		</Tooltip>
	</Box>
)

const Answer = ({ turn }: { turn: Turn }) => {
	if (turn.error) return <Alert severity="error">{turn.error}</Alert>
	const r = turn.result
	if (!r) return <Stack direction="row" spacing={1} alignItems="center"><CircularProgress size={16} /><Typography variant="body2" color="text.secondary">Writing and checking a query…</Typography></Stack>
	return (
		<Stack spacing={1}>
			<Status result={r} />
			{r.refused && <Alert severity="info">{r.refusal_reason}</Alert>}
			{r.cypher && <CypherBlock cypher={r.cypher} />}
			{r.error && <Alert severity="error" sx={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{r.error.slice(0, 800)}</Alert>}
			{r.warnings.map((w, i) => <Typography key={i} variant="caption" color="text.secondary">⚠ {w.slice(0, 240)}</Typography>)}
		</Stack>
	)
}

const Results = ({ result, tooltip_templates_nodes, tooltip_templates_edges, header_endpoint }: {
	result: ChatResult,
	tooltip_templates_nodes: { [key: string]: Array<{ [key: string]: string }> },
	tooltip_templates_edges: { [key: string]: Array<{ [key: string]: string }> },
	header_endpoint: string,
}) => {
	const has_graph = Boolean(result.graph && result.graph.nodes.length)
	const [view, setView] = useState<"table" | "graph">(has_graph ? "graph" : "table")
	useEffect(() => setView(has_graph ? "graph" : "table"), [result, has_graph])
	const columns: GridColDef[] = result.columns.map((c, i) => ({
		field: `c${i}`, headerName: c, flex: 1, minWidth: 140,
		valueGetter: (p) => p.row[c], valueFormatter: (p) => format_cell(p.value),
		sortComparator: (a, b) => (typeof a === "number" && typeof b === "number") ? a - b : format_cell(a).localeCompare(format_cell(b)),
	}))
	const rows = (result.rows || []).map((r, id) => ({ id, ...r }))
	return (
		<Card>
			<Box sx={{ paddingX: 2.5, paddingY: 1.5, borderBottom: 1, borderColor: "divider", backgroundColor: "paperGray.main" }}>
				<Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
					<Typography variant="subtitle2" sx={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{result.question}</Typography>
					<Stack direction="row" spacing={1} alignItems="center">
						{has_graph && <ToggleButtonGroup size="small" exclusive value={view} onChange={(_, v) => v && setView(v)}>
							<ToggleButton value="graph">Graph</ToggleButton>
							<ToggleButton value="table">Table</ToggleButton>
						</ToggleButtonGroup>}
						<Tooltip title="Download rows (TSV)">
							<span><IconButton size="small" disabled={!rows.length}
								onClick={() => fileDownload(to_tsv(result.columns, result.rows || []), "custom_query.tsv")}>
								<DownloadIcon fontSize="small" />
							</IconButton></span>
						</Tooltip>
					</Stack>
				</Stack>
			</Box>
			<CardContent>
				{result.truncated && <Alert severity="info" sx={{ marginBottom: 1 }}>Showing the first {rows.length} of {result.row_count} rows.</Alert>}
				{view === "graph" && has_graph ?
					<div style={{ minHeight: 650, position: "relative" }}>
						<Cytoscape
							elements={result.graph}
							wide={true}
							stepsize={100}
							tooltip_templates_nodes={tooltip_templates_nodes}
							tooltip_templates_edges={tooltip_templates_edges}
							filter_field="filter"
							header_endpoint={header_endpoint}
							curve_style="bezier"
						/>
					</div> :
					rows.length ?
						<div style={{ height: 650 }}>
							<DataGrid rows={rows} columns={columns} density="compact" disableSelectionOnClick
								rowsPerPageOptions={[25, 50, 100]} initialState={{ pagination: { pageSize: 25 } }} />
						</div> :
						<Typography color="text.secondary">The query ran and returned no rows.</Typography>
				}
			</CardContent>
		</Card>
	)
}

export default function CustomQueryChat({ examples = [], model, tooltip_templates_nodes, tooltip_templates_edges, header_endpoint }: {
	examples?: string[],
	model: string,
	tooltip_templates_nodes: { [key: string]: Array<{ [key: string]: string }> },
	tooltip_templates_edges: { [key: string]: Array<{ [key: string]: string }> },
	header_endpoint: string,
}) {
	const [turns, setTurns] = useState<Turn[]>([])
	const [active, setActive] = useState<number | null>(null)
	const [question, setQuestion] = useState("")
	const [busy, setBusy] = useState(false)
	const bottom = useRef<HTMLDivElement>(null)
	useEffect(() => { bottom.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }) }, [turns.length])
	// ?q=<question> asks it on load, so a question can be shared as a link
	const initial_question = useSearchParams().get("q")
	const asked_initial = useRef(false)

	const submit = async (text: string) => {
		const q = text.trim()
		if (!q || busy) return
		// follow-ups see only turns that produced a working query
		const history = turns.filter(t => t.result?.valid && t.result.cypher)
			.slice(-HISTORY_TURNS).map(t => ({ question: t.question, cypher: t.result.cypher }))
		const index = turns.length
		setTurns(ts => [...ts, { question: q }])
		setQuestion("")
		setBusy(true)
		try {
			const res = await fetch(`${process.env.NEXT_PUBLIC_PREFIX || ""}/api/custom_query`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ question: q, history }),
			})
			const body = await res.json()
			if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`)
			setTurns(ts => ts.map((t, i) => i === index ? { ...t, result: body } : t))
			if (body.valid && body.row_count !== null) setActive(index)
		} catch (e) {
			setTurns(ts => ts.map((t, i) => i === index ? { ...t, error: e.message || "Request failed" } : t))
		} finally {
			setBusy(false)
		}
	}
	useEffect(() => {
		if (initial_question && !asked_initial.current) { asked_initial.current = true; submit(initial_question) }
	}, [initial_question])  // eslint-disable-line react-hooks/exhaustive-deps
	const onSubmit = (e: FormEvent) => { e.preventDefault(); submit(question) }
	const onKeyDown = (e: KeyboardEvent) => {
		if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(question) }
	}
	const active_result = active !== null ? turns[active]?.result : null

	return (
		<Grid container spacing={3}>
			<Grid item xs={12} md={5} lg={4}>
				<Stack spacing={2}>
					<Card>
						<CardContent>
							<Stack spacing={2}>
								<Stack direction="row" alignItems="center" justifyContent="space-between">
									<SectionLabel>Conversation</SectionLabel>
									<Tooltip title="Clear conversation (follow-ups start fresh)">
										<span><IconButton size="small" disabled={busy || !turns.length} onClick={() => { setTurns([]); setActive(null) }}>
											<DeleteSweepIcon fontSize="small" />
										</IconButton></span>
									</Tooltip>
								</Stack>
								{turns.length === 0 && <Typography variant="body2" color="text.secondary">
									Ask a question about patients, genes, PTM sites, pathways, drugs or diagnoses.
									Follow-up questions refine the previous query.
								</Typography>}
								{turns.map((t, i) => (
									<Stack key={i} spacing={1}
										onClick={() => t.result?.valid && t.result.row_count !== null && setActive(i)}
										sx={{
											padding: 1.25, borderRadius: "10px", border: 1,
											borderColor: active === i ? "secondary.main" : "divider",
											cursor: t.result?.valid ? "pointer" : "default",
										}}>
										<Typography variant="body2" sx={{ fontWeight: 600 }}>{t.question}</Typography>
										<Answer turn={t} />
									</Stack>
								))}
								<div ref={bottom} />
								<Box component="form" onSubmit={onSubmit}>
									<Stack direction="row" spacing={1} alignItems="flex-end">
										<TextField fullWidth multiline maxRows={6} size="small" disabled={busy}
											placeholder={turns.length ? "Ask a follow-up…" : "Which kinases are enriched in patient 7316-5458?"}
											value={question} onChange={e => setQuestion(e.target.value)} onKeyDown={onKeyDown}
											inputProps={{ maxLength: 1000 }} />
										<IconButton type="submit" color="secondary" disabled={busy || !question.trim()}>
											{busy ? <CircularProgress size={20} /> : <SendIcon />}
										</IconButton>
									</Stack>
								</Box>
								{examples.length > 0 && <Stack spacing={0.5}>
									<Typography variant="caption" color="text.secondary">Examples</Typography>
									<Stack direction="row" flexWrap="wrap" useFlexGap spacing={0.5}>
										{examples.map(e => <Chip key={e} size="small" label={e} clickable disabled={busy} onClick={() => submit(e)}
											sx={{ height: "auto", "& .MuiChip-label": { whiteSpace: "normal", paddingY: 0.5 } }} />)}
									</Stack>
								</Stack>}
								<Typography variant="caption" color="text.secondary">
									Queries are written by an LLM ({model}), checked against the graph schema and run read-only.
									Check the Cypher before relying on a result.
								</Typography>
							</Stack>
						</CardContent>
					</Card>
				</Stack>
			</Grid>
			<Grid item xs={12} md={7} lg={8}>
				{active_result ?
					<Results result={active_result}
						tooltip_templates_nodes={tooltip_templates_nodes}
						tooltip_templates_edges={tooltip_templates_edges}
						header_endpoint={header_endpoint} /> :
					<Card><CardContent>
						<Typography color="text.secondary">Results of the selected question appear here, as a table, and as a graph when the query returns nodes or relationships.</Typography>
					</CardContent></Card>
				}
			</Grid>
		</Grid>
	)
}
