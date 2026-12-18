import { Grid, Stack, Typography } from "@mui/material"
import { initialize_kg } from "../TermAndGeneSearch"
import { MODEL } from "@/app/api/custom_query/helper"
import CustomQueryChat from "./chat"

// Natural-language questions → LLM-written Cypher (see app/api/custom_query). The conversation lives in the browser.
const CustomQuery = async ({ props }: {
	props: {
		title?: string,
		description?: string,
		examples?: Array<string>,
	}
}) => {
	const { schema, tooltip_templates_nodes, tooltip_templates_edges } = await initialize_kg()
	const header_endpoint = (schema.header.tabs.filter(i => i.component === 'KnowledgeGraph')[0] || { endpoint: '/' }).endpoint
	return (
		<Grid container spacing={3}>
			{(props.title || props.description) && <Grid item xs={12}>
				<Stack spacing={0.75}>
					{props.title && <Typography variant={"h2"}>{props.title}</Typography>}
					{props.description && <Typography variant={"subtitle1"} sx={{ color: "text.secondary", maxWidth: 820 }}>{props.description}</Typography>}
				</Stack>
			</Grid>}
			<Grid item xs={12}>
				<CustomQueryChat
					examples={props.examples}
					model={MODEL}
					tooltip_templates_nodes={tooltip_templates_nodes}
					tooltip_templates_edges={tooltip_templates_edges}
					header_endpoint={header_endpoint}
				/>
			</Grid>
		</Grid>
	)
}

export default CustomQuery
