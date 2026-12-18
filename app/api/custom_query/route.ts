import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { z } from "zod"
import { ask, HISTORY_TURNS, HistoryTurn } from "./helper"

export const dynamic = "force-dynamic"

const input_schema = z.object({
	question: z.string().trim().min(1).max(1000),
	// earlier turns, kept by the browser: each question with the Cypher that answered it
	history: z.array(z.object({
		question: z.string().max(1000),
		cypher: z.string().max(5000),
	})).max(HISTORY_TURNS).default([]),
})

/**
 * @swagger
 * /api/custom_query:
 *   post:
 *     description: Translate a natural-language question into a read-only Cypher query with an LLM, validate it against the graph schema (EXPLAIN, with automatic repair), run it and return the rows
 *     tags:
 *       - custom queries
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [question]
 *             properties:
 *               question:
 *                 type: string
 *                 example: Which kinases are enriched in patient 7316-5458?
 *               history:
 *                 type: array
 *                 description: Up to 6 earlier turns, for follow-up questions
 *                 items:
 *                   type: object
 *                   properties:
 *                     question:
 *                       type: string
 *                     cypher:
 *                       type: string
 *     responses:
 *       200:
 *         description: Generated Cypher, validation status, refusal (if any), rows and an optional graph
 */
export async function POST(req: NextRequest) {
	let body: unknown
	try {
		body = await req.json()
	} catch {
		return NextResponse.json({ error: "Request body must be JSON" }, { status: 400 })
	}
	const parsed = input_schema.safeParse(body)
	if (parsed.success === false) return NextResponse.json({ error: parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ") }, { status: 400 })
	try {
		const { question, history } = parsed.data
		return NextResponse.json(await ask(question, history as HistoryTurn[]), { status: 200 })
	} catch (e) {
		console.error(e)
		return NextResponse.json({ error: e.message || "Custom query failed" }, { status: 502 })
	}
}
