// Natural-language → Cypher chat for the Custom Query page.
// TypeScript port of chatbot/cypher_chat.py (CypherChat.ask and its checks); keep the two in sync.
// Pipeline per question: LLM (LiteLLM proxy) → extract Cypher or refusal → undirect :interacts →
// flip impossible arrows → write guard + schema lint + EXPLAIN → repair loop → read-only run →
// one re-check when the query returns no rows.
import neo4j from "neo4j-driver"
import { neo4jDriver } from "@/utils/neo4j"
import { resolve_results } from "../knowledge_graph/resolver"
import { initialize } from "../initialize/helper"
import { NetworkSchema } from "../knowledge_graph/route"
import { SYSTEM_PROMPT } from "./system_prompt"

export const LITELLM_URL = (process.env.LITELLM_BASE_URL || "http://10.90.121.213:4000/v1").replace(/\/+$/, "")
export const MODEL = process.env.CUSTOM_QUERY_MODEL || "qwen3.5-coder-35b"
const MAX_RETRIES = 2
const QUERY_TIMEOUT_MS = 30_000
const LLM_TIMEOUT_MS = 90_000
const MAX_ROWS = 500           // rows sent to the browser (row_count still reports the total)
const MAX_GRAPH_ITEMS = 500    // nodes + relationships drawn in the graph view
export const HISTORY_TURNS = 6 // question/answer pairs kept for follow-ups

type Message = { role: "system" | "user" | "assistant", content: string }
export type HistoryTurn = { question: string, cypher: string }
export type Refusal = "read_only" | "not_in_schema"

export type ChatResult = {
	question: string,
	cypher: string | null,
	valid: boolean,
	refused: boolean,
	refusal: Refusal | null,
	refusal_reason: string | null,
	error: string | null,
	attempts: number,
	zero_row_retry: boolean,
	warnings: string[],
	columns: string[],
	rows: Array<{ [key: string]: any }> | null,
	row_count: number | null,
	truncated: boolean,
	llm_seconds: number,
	db_seconds: number,
	graph: NetworkSchema | null,
}

// --------------------------------------------------------------------------- text helpers
const WRITE_KEYWORDS = /\b(CREATE|MERGE|SET|DELETE|DETACH|REMOVE|DROP|FOREACH|LOAD\s+CSV|IN\s+TRANSACTIONS)\b/i
const REFUSAL = /write operations are not allowed/i
// Tolerant of "NOT_IN_SCHEMA - ..." / "NOT IN SCHEMA: ..." and of markdown around it.
const NOT_IN_SCHEMA = /NOT[_ ]IN[_ ]SCHEMA\b[*`]*\s*[:\-\u2013\u2014]?\s*(.*)/i
// One hop in a pattern: (a:Label)-[r:TYPE]->(  -- right node captured in a lookahead so chains overlap.
// Groups: 1 left var, 2 left label, 3 "<", 4 types, 5 ">", 6 right var, 7 right label.
const HOP_SRC = String.raw`\(\s*(\w*)\s*(?::\s*(\w+))?[^()]*\)\s*(<?)-\[\s*\w*\s*(?::\s*([\w|]+))?[^\]]*\]-(>?)\s*(?=\(\s*(\w*)\s*(?::\s*(\w+))?)`
const NODE_LABELS_SRC = String.raw`\(\s*(\w+)\s*((?::\s*\w+)+)`

const ZERO_ROW_HINT =
	"The query is valid but returned no rows. Re-check it against the schema:\n" +
	"1. Relationship directions exactly as listed (e.g. (:Pathway)-[:contains]->(:Gene)).\n" +
	"2. String values are case-sensitive: for disease, subtype, region or pathway names use " +
	"toLower(x.label) CONTAINS '...' instead of exact equality.\n" +
	"3. Every node needs its own variable name.\n" +
	"4. The right relationship type (*_gene = RNA level, *_protein = protein level).\n" +
	"If the query is already correct and the answer is genuinely empty, return it unchanged. " +
	"Reply with one ```cypher block."

// Targeted advice appended to specific Neo4j errors the model cannot fix from the raw message.
const ERROR_HINTS: { [key: string]: string } = {
	"PatternExpressions are not allowed to introduce new variables":
		"Rewrite EXISTS((a)-[:R]-(b:Label)) as EXISTS { MATCH (a)-[:R]-(b:Label) }, " +
		"or put the pattern in the MATCH clause.",
	"Variable `": "Every variable must be defined in MATCH or WITH before it is used; after WITH, " +
		"only the variables listed in that WITH remain in scope.",
	"Aggregation column contains implicit grouping expressions":
		"Compute aggregates in a WITH clause first, then use the aliases in RETURN/ORDER BY.",
	"In a WITH/RETURN with DISTINCT or an aggregation":
		"ORDER BY can only use the aliases returned by the RETURN/WITH it follows.",
	"unknown property":
		"Use only the properties listed in the schema. Patient clinical attributes are " +
		"relationships, not properties: (p:Patient)-[:diagnosis]->(d:Disease), " +
		"(p)-[:subtype]->(s:MolecularSubtype), (p)-[:location]->(c:CNSRegion).",
}

const REPAIR_PUSHBACK =
	"The error above comes from how the query was written, not from missing data: every label " +
	"and relationship type in the schema exists in the graph (e.g. diagnosis, subtype and " +
	"location are relationships from Patient). Do not reply NOT_IN_SCHEMA. Write the corrected " +
	"query using the schema and reply with one ```cypher block."

// EXPLAIN notifications that mean the query names something absent from the graph
const UNKNOWN_NOTIFICATIONS: { [code: string]: string } = {
	"Neo.ClientNotification.Statement.UnknownLabelWarning": "label",
	"Neo.ClientNotification.Statement.UnknownRelationshipTypeWarning": "relationship type",
	"Neo.ClientNotification.Statement.UnknownPropertyKeyWarning": "property",
}

export const extract_cypher = (text: string): string | null => {
	const m = text.match(/```(?:cypher|sql)?\s*\n([\s\S]*?)```/i)
	let q = (m ? m[1] : text).trim()
	q = q.replace(/^CYPHER\s+\d+\s+/i, "")  // 5.26 rejects CYPHER 25
	q = q.replace(/;+\s*$/, "").trim()
	return /^(MATCH|OPTIONAL|WITH|UNWIND|CALL|RETURN)\b/i.test(q) ? q : null
}

/** [kind, reason] when the reply declines instead of giving a query. A reply with a query is never a refusal. */
export const detect_refusal = (reply: string): [Refusal, string] | null => {
	if (extract_cypher(reply) !== null) return null
	if (REFUSAL.test(reply)) return ["read_only", "Write operations are not allowed."]
	const m = reply.match(NOT_IN_SCHEMA)
	if (m) {
		const reason = (m[1].split("\n")[0] || "").trim().replace(/^[`*"'{} ]+|[`*"'{} ]+$/g, "")
		return ["not_in_schema", reason || "The graph does not contain the data needed."]
	}
	return null
}

/** Mask string literals (same length) so patterns inside strings are ignored. */
const strip_strings = (q: string) => q.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g,
	(s) => "'" + "_".repeat(s.length - 2) + "'")

/** [offset, text] of each UNION branch; variables are scoped per branch. */
const union_parts = (q: string): Array<[number, string]> => {
	const parts: Array<[number, string]> = []
	let last = 0
	for (const m of Array.from(q.matchAll(/\bUNION(?:\s+ALL)?\b/gi))) {
		parts.push([last, q.slice(last, m.index)])
		last = m.index + m[0].length
	}
	parts.push([last, q.slice(last)])
	return parts
}

/** `interacts` pairs are stored once in arbitrary direction; never match it directed. */
export const undirect_interacts = (q: string) => q
	.replace(/<-(\[\s*\w*\s*:\s*interacts\s*(?:\{[^\]]*\})?\s*\])-(?!>)/g, "-$1-")
	.replace(/(?<!<)-(\[\s*\w*\s*:\s*interacts\s*(?:\{[^\]]*\})?\s*\])->/g, "-$1-")

const first_error_line = (err: string) => {
	const lines = err.split("\n").filter(l => l.trim() && !/^["^]/.test(l.trim()))
	if (!lines.length) return err
	return lines[0].startsWith("The query") ? lines[lines.length - 1] : lines[0]
}

// --------------------------------------------------------------------------- neo4j helpers
const read_session = () => neo4jDriver.session({ defaultAccessMode: neo4j.session.READ })

const to_jsonable = (v: any): any => {
	if (v === null || v === undefined) return v
	if (neo4j.isInt(v)) return v.inSafeRange() ? v.toNumber() : v.toString()
	if (v instanceof neo4j.types.Node) return { _labels: [...v.labels].sort(), ...to_jsonable(v.properties) }
	if (v instanceof neo4j.types.Relationship) return { _type: v.type, ...to_jsonable(v.properties) }
	if (v instanceof neo4j.types.Path) return [to_jsonable(v.start), ...v.segments.map(s => to_jsonable(s.end))]
	if (neo4j.isDate(v) || neo4j.isDateTime(v) || neo4j.isLocalDateTime(v) || neo4j.isTime(v)
		|| neo4j.isLocalTime(v) || neo4j.isDuration(v) || neo4j.isPoint(v)) return v.toString()
	if (Array.isArray(v)) return v.map(to_jsonable)
	if (typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, to_jsonable(x)]))
	return v
}

/** Collect the ids of graph elements anywhere in the result, for the graph view. */
const collect_graph_ids = (v: any, node_ids: Set<number>, rel_ids: Set<number>) => {
	if (v === null || v === undefined) return
	if (v instanceof neo4j.types.Node) node_ids.add(v.identity.toNumber())
	else if (v instanceof neo4j.types.Relationship) rel_ids.add(v.identity.toNumber())
	else if (v instanceof neo4j.types.Path) {
		node_ids.add(v.start.identity.toNumber())
		for (const s of v.segments) { rel_ids.add(s.relationship.identity.toNumber()); node_ids.add(s.end.identity.toNumber()) }
	}
	else if (Array.isArray(v)) v.forEach(x => collect_graph_ids(x, node_ids, rel_ids))
	else if (typeof v === "object" && !neo4j.isInt(v)) Object.values(v).forEach(x => collect_graph_ids(x, node_ids, rel_ids))
}

type RawResult = { keys: string[], records: any[] }

const execute = async (q: string, params: { [key: string]: any } = {}): Promise<RawResult> => {
	const session = read_session()
	try {
		const res = await session.readTransaction(tx => tx.run(q, params), { timeout: QUERY_TIMEOUT_MS })
		const keys = res.records.length ? res.records[0].keys as string[] : []
		return { keys, records: res.records }
	} finally {
		await session.close()
	}
}

const execute_rows = async (q: string, params: { [key: string]: any } = {}) =>
	(await execute(q, params)).records.map(r => to_jsonable(r.toObject()))

// (source label, rel type, target label) actually present in the graph; cached per server process
type Triple = [string, string, string]
let triples_promise: Promise<{ set: Set<string>, srcs: Map<string, Set<string>>, tgts: Map<string, Set<string>>, labels: Set<string> }> | null = null
const tkey = (a: string, t: string, b: string) => `${a}\u0000${t}\u0000${b}`

const get_triples = () => {
	if (triples_promise === null) {
		triples_promise = execute_rows(
			"MATCH (a)-[r]->(b) WITH labels(a)[0] AS s, type(r) AS t, labels(b)[0] AS d RETURN DISTINCT s, t, d"
		).then(rows => {
			const set = new Set<string>(), srcs = new Map<string, Set<string>>(), tgts = new Map<string, Set<string>>(), labels = new Set<string>()
			for (const { s, t, d } of rows as Array<{ s: string, t: string, d: string }>) {
				set.add(tkey(s, t, d))
				if (!srcs.has(t)) srcs.set(t, new Set())
				if (!tgts.has(t)) tgts.set(t, new Set())
				srcs.get(t).add(s); tgts.get(t).add(d)
				labels.add(s); labels.add(d)
			}
			return { set, srcs, tgts, labels }
		}).catch(e => { triples_promise = null; throw e })
	}
	return triples_promise
}

type Hop = { m: any, off: number, a: string | null, t: string, b: string | null }
type Part = { var_labels: Map<string, Set<string>>, hops: Hop[] }

/** Per UNION branch: labels bound to each variable, and every directed, typed hop. */
const parse_hops = (q: string): Part[] => {
	const masked = strip_strings(q)
	return union_parts(masked).map(([off, part]) => {
		const var_labels = new Map<string, Set<string>>()
		for (const m of Array.from(part.matchAll(new RegExp(NODE_LABELS_SRC, "g")))) {
			if (!var_labels.has(m[1])) var_labels.set(m[1], new Set())
			for (const l of m[2].split(":")) if (l.trim()) var_labels.get(m[1]).add(l.trim())
		}
		const label = (v: string, lab: string | undefined) => {
			if (lab) return lab
			const ls = var_labels.get(v)
			return ls && ls.size === 1 ? Array.from(ls)[0] : null
		}
		const hops: Hop[] = []
		// "d" flag: group offsets are needed to flip arrows in place
		for (const m of Array.from(part.matchAll(new RegExp(HOP_SRC, "gd")))) {
			const [, lv, ll, left_arrow, types, right_arrow, rv, rl] = m
			if (!types || Boolean(left_arrow) === Boolean(right_arrow)) continue  // untyped or undirected
			let a = label(lv, ll), b = label(rv, rl)
			if (left_arrow) [a, b] = [b, a]
			for (const t of types.split("|")) hops.push({ m, off, a, t, b })
		}
		return { var_labels, hops }
	})
}

/** Flip a hop's arrow when only the reverse (src, type, tgt) exists in the graph; such a hop can never match. */
const fix_directions = async (q: string): Promise<[string, string[]]> => {
	const { set } = await get_triples()
	const edits: Array<[number, number, string]> = [], notes: string[] = []
	for (const { hops } of parse_hops(q)) {
		for (const { m, off, a, t, b } of hops) {
			if ((m[4] || "").includes("|") || !(a && b)) continue
			if (!set.has(tkey(a, t, b)) && set.has(tkey(b, t, a))) {
				const left = off + m.indices[3][0], right = off + m.indices[5][0]
				if (m[3]) edits.push([right, 0, ">"], [left, 1, ""])  // (x)<-[]-(y) -> (x)-[]->(y)
				else edits.push([right, 1, ""], [left, 0, "<"])       // (x)-[]->(y) -> (x)<-[]-(y)
				notes.push(`flipped :${t} to (:${b})-[:${t}]->(:${a})`)
			}
		}
	}
	for (const [pos, n, ins] of edits.sort((x, y) => y[0] - x[0])) q = q.slice(0, pos) + ins + q.slice(pos + n)
	return [q, notes]
}

/** Schema checks EXPLAIN cannot do: relationship direction, one variable bound to two labels. */
const lint = async (q: string): Promise<string | null> => {
	const { set, srcs, tgts } = await get_triples()
	const join = (s: Set<string>) => Array.from(s).sort().join("/")
	const problems: string[] = []
	for (const { var_labels, hops } of parse_hops(q)) {
		for (const [v, ls] of Array.from(var_labels)) {
			if (ls.size > 1) problems.push(`variable \`${v}\` is used for different nodes (${Array.from(ls).sort().join(", ")}); give each node its own variable`)
		}
		for (const { a, t, b } of hops) {
			if (!srcs.has(t)) continue  // unknown type: EXPLAIN reports it
			if (a && b && !set.has(tkey(a, t, b))) {
				if (set.has(tkey(b, t, a))) problems.push(`wrong direction: (:${a})-[:${t}]->(:${b}) does not exist; the schema is (:${b})-[:${t}]->(:${a})`)
				else problems.push(`(:${a})-[:${t}]->(:${b}) does not exist; \`${t}\` goes from ${join(srcs.get(t))} to ${join(tgts.get(t))}`)
			} else if (a && !b && !srcs.get(t).has(a)) {
				problems.push(`\`${t}\` relationships start at ${join(srcs.get(t))}, not ${a}`)
			} else if (b && !a && !tgts.get(t).has(b)) {
				problems.push(`\`${t}\` relationships end at ${join(tgts.get(t))}, not ${b}`)
			}
		}
	}
	return problems.length ? "The query does not match the graph schema:\n- " + Array.from(new Set(problems)).join("\n- ") : null
}

/** For a zero-row query: string literals on id/label that match no node, with real alternatives. */
const value_hints = async (q: string): Promise<string[]> => {
	const literals: Array<[string, string, string]> = []
	for (const [, part] of union_parts(q)) {
		const var_labels = new Map<string, string>()
		for (const m of Array.from(part.matchAll(new RegExp(NODE_LABELS_SRC, "g")))) {
			var_labels.set(m[1], m[2].replace(/^:+|:+$/g, "").split(":")[0].trim())
		}
		for (const m of Array.from(part.matchAll(/\(\s*\w*\s*:\s*(\w+)\s*\{([^}]*)\}/g))) {
			for (const p of Array.from(m[2].matchAll(/\b(id|label|ontology_label)\s*:\s*'([^']*)'/g))) literals.push([m[1], p[1], p[2]])
		}
		for (const p of Array.from(part.matchAll(/\b(\w+)\.(id|label|ontology_label)\s*=\s*'([^']*)'/g))) {
			if (var_labels.has(p[1])) literals.push([var_labels.get(p[1]), p[2], p[3]])
		}
	}
	const { labels } = await get_triples()
	const categorical = ["Disease", "MolecularSubtype", "CNSRegion"]
	const hints: string[] = []
	const seen = new Set<string>()
	for (const [lab, prop, val] of literals) {
		const k = tkey(lab, prop, val)
		if (seen.has(k) || !labels.has(lab)) continue  // labels come from the graph, so safe to interpolate
		seen.add(k)
		const [{ c }] = await execute_rows(`MATCH (n:\`${lab}\`) WHERE n[$p] = $v RETURN count(n) AS c`, { p: prop, v: val })
		if (c) continue
		const similar = (await execute_rows(
			`MATCH (n:\`${lab}\`) WHERE toLower(n[$p]) CONTAINS toLower($v) OR toLower($v) CONTAINS toLower(n[$p]) ` +
			"RETURN DISTINCT n[$p] AS x LIMIT 6", { p: prop, v: val })).map(r => r.x)
		let hint = `No ${lab} has ${prop} = '${val}' (values are case-sensitive).`
		if (similar.length) hint += " Existing values: " + similar.map(x => `'${x}'`).join(", ") + "."
		// words in the literal that name a different categorical node type, e.g. 'SHH' -> MolecularSubtype
		for (const word of Array.from(new Set(val.split(/[^A-Za-z0-9]+/).filter(w => w.length >= 3)))) {
			for (const other of categorical) {
				if (other === lab) continue
				const hits = (await execute_rows(
					`MATCH (n:\`${other}\`) WHERE toLower(n.label) CONTAINS toLower($w) RETURN n.label AS x LIMIT 5`, { w: word })).map(r => r.x)
				if (hits.length) hint += ` '${word}' matches ${other} labels: ` + hits.map(x => `'${x}'`).join(", ") + "."
			}
		}
		hints.push(hint)
	}
	return hints
}

/** [error, warnings]; error === null means the query may be run. */
const validate = async (q: string): Promise<[string | null, string[]]> => {
	if (WRITE_KEYWORDS.test(strip_strings(q))) return ["Write clauses are not allowed; the query must be read-only.", []]
	const lint_err = await lint(q)
	if (lint_err) return [lint_err, []]
	const session = read_session()
	let summary
	try {
		summary = (await session.run("EXPLAIN " + q)).summary
	} catch (e) {
		return [`${e.code || "Error"}: ${e.message}`, []]
	} finally {
		await session.close()
	}
	if (summary.queryType && summary.queryType !== "r") return [`Query type is '${summary.queryType}', only read queries are allowed.`, []]
	const unknown: string[] = [], warnings: string[] = []
	for (const n of summary.notifications || []) {
		const kind = UNKNOWN_NOTIFICATIONS[n.code]
		if (kind) {
			const m = (n.description || "").match(/\(the missing [\w ]+ is: (.+?)\)/)
			unknown.push(`unknown ${kind}: ${m ? m[1] : n.description}`)
		} else if (n.severity === "WARNING") warnings.push(n.title || n.description)
	}
	if (unknown.length) return ["The query references labels, relationship types or properties that do not exist in this graph:\n- " + unknown.join("\n- "), warnings]
	return [null, warnings]
}

/** Draw the nodes and relationships the query returned, with the app's usual styling. */
const resolve_graph = async (records: any[]): Promise<NetworkSchema | null> => {
	const node_ids = new Set<number>(), rel_ids = new Set<number>()
	for (const r of records) collect_graph_ids(r.toObject(), node_ids, rel_ids)
	if (!node_ids.size && !rel_ids.size) return null
	const { aggr_scores, colors, arrow_shape } = await initialize()
	const rels = Array.from(rel_ids).slice(0, MAX_GRAPH_ITEMS)
	const nodes = Array.from(node_ids).slice(0, MAX_GRAPH_ITEMS)
	return resolve_results({
		query: `
			MATCH (a)-[r]->(b) WHERE id(r) IN $rels RETURN [a, b] AS n, [r] AS r
			UNION ALL
			MATCH (x) WHERE id(x) IN $nodes RETURN [x] AS n, [] AS r`,
		query_params: { rels, nodes },
		terms: [], fields: ["id"],
		aggr_scores, colors, arrow_shape,
		distinct_edges: true,
	})
}

// --------------------------------------------------------------------------- LLM
const complete = async (messages: Message[]): Promise<string> => {
	const key = process.env.LITELLM_API_KEY
	if (!key) throw new Error("LITELLM_API_KEY is not set on the server")
	const res = await fetch(`${LITELLM_URL}/chat/completions`, {
		method: "POST",
		headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}` },
		body: JSON.stringify({ model: MODEL, messages, temperature: 0 }),
		signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
		cache: "no-store",
	})
	if (!res.ok) throw new Error(`LLM request failed (${res.status}): ${(await res.text()).slice(0, 300)}`)
	const body = await res.json()
	return body?.choices?.[0]?.message?.content || ""
}

// --------------------------------------------------------------------------- ask
export const ask = async (question: string, history: HistoryTurn[] = []): Promise<ChatResult> => {
	const res: ChatResult = {
		question, cypher: null, valid: false, refused: false, refusal: null, refusal_reason: null,
		error: null, attempts: 0, zero_row_retry: false, warnings: [], columns: [], rows: null,
		row_count: null, truncated: false, llm_seconds: 0, db_seconds: 0, graph: null,
	}
	const base: Message[] = [{ role: "system", content: SYSTEM_PROMPT }]
	for (const h of history.slice(-HISTORY_TURNS)) {
		base.push({ role: "user", content: h.question }, { role: "assistant", content: "```cypher\n" + h.cypher + "\n```" })
	}
	const convo: Message[] = [{ role: "user", content: question }]
	let repairs = 0
	let records: any[] = []

	while (true) {
		res.attempts += 1
		let t0 = performance.now()
		const reply = await complete([...base, ...convo])
		res.llm_seconds += (performance.now() - t0) / 1000
		let q = extract_cypher(reply)
		const refusal = detect_refusal(reply)
		if (refusal) {
			if (res.valid) break  // declined during the zero-row re-check: keep the valid query
			if (repairs) {
				// Refusals are only honoured before any query was tried: after a validation error,
				// models misuse NOT_IN_SCHEMA to describe the error, so count it as a failed repair.
				if (repairs >= MAX_RETRIES) break  // res.error holds the last validation error
				repairs += 1
				convo.push({ role: "assistant", content: reply }, { role: "user", content: REPAIR_PUSHBACK })
				continue
			}
			res.refused = true
			;[res.refusal, res.refusal_reason] = refusal
			res.error = null
			break
		}
		const notes: string[] = []
		if (q !== null) {
			const fixed = undirect_interacts(q)
			if (fixed !== q) notes.push("rewrote directed :interacts as undirected")
			const [flipped, flips] = await fix_directions(fixed)
			q = flipped
			notes.push(...flips)
		}
		let [err, warnings] = q === null ? ["No Cypher query found in the reply.", []] as [string, string[]] : await validate(q)

		if (err !== null) {
			if (res.valid) break  // the zero-row re-check produced a bad query; keep the earlier one
			res.error = err
			if (repairs >= MAX_RETRIES) { res.cypher = q; break }
			repairs += 1
			for (const [k, h] of Object.entries(ERROR_HINTS)) if (err.includes(k)) err += `\nHint: ${h}`
			convo.push({ role: "assistant", content: reply }, {
				role: "user",
				content: `That query is invalid:\n${err}\n\nFix it using only the schema provided. Reply with one \`\`\`cypher block.`,
			})
			continue
		}

		if (res.valid && q === res.cypher) break  // model stands by its zero-row query
		let raw: RawResult | null = null, run_err: string | null = null
		t0 = performance.now()
		try {
			raw = await execute(q)
		} catch (e) {
			run_err = `${e.code || "Error"}: ${e.message}`
		}
		const db_s = (performance.now() - t0) / 1000
		if (res.valid && !(raw && raw.records.length)) break  // re-check did not help; keep the first query
		res.cypher = q; res.valid = true; res.error = run_err
		res.warnings = [...warnings, ...notes]
		res.db_seconds = db_s
		records = raw ? raw.records : []
		res.columns = raw ? raw.keys : []
		res.row_count = raw ? raw.records.length : null
		if (!raw || raw.records.length || res.zero_row_retry) break
		res.zero_row_retry = true
		const hints = await value_hints(q)
		const hint = hints.length ? ZERO_ROW_HINT.replace("Re-check it against the schema:",
			"Values checked in the database:\n- " + hints.join("\n- ") + "\n\nAlso re-check it against the schema:") : ZERO_ROW_HINT
		convo.push({ role: "assistant", content: reply }, { role: "user", content: hint })
	}

	if (res.valid && res.row_count !== null) {
		res.rows = records.slice(0, MAX_ROWS).map(r => to_jsonable(r.toObject()))
		res.truncated = records.length > MAX_ROWS
		try {
			res.graph = await resolve_graph(records)
		} catch (e) {
			console.error(e)
			res.warnings.push("could not build the graph view: " + first_error_line(e.message || String(e)))
		}
	}
	res.llm_seconds = Math.round(res.llm_seconds * 10) / 10
	res.db_seconds = Math.round(res.db_seconds * 100) / 100
	return res
}
