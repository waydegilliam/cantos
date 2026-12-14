interface AstNode {
	type: string
	parent?: AstNode
	name?: string
	id?: AstNode
	key?: AstNode
	accessibility?: string
	source?: unknown
	specifiers?: readonly AstNode[]
	local?: AstNode
	declaration?: AstNode
	declarations?: readonly AstNode[]
	init?: AstNode
	body?: AstNode | readonly AstNode[]
	params?: readonly AstNode[]
	returnType?: AstNode
	typeParameters?: AstNode
	typeArguments?: AstNode
	typeAnnotation?: AstNode
	typeParameter?: AstNode
	left?: AstNode
	parameter?: AstNode
	members?: readonly AstNode[]
	elementType?: AstNode
	elementTypes?: readonly AstNode[]
	types?: readonly AstNode[]
	constraint?: AstNode
	default?: AstNode
	checkType?: AstNode
	extendsType?: AstNode
	trueType?: AstNode
	falseType?: AstNode
	argument?: AstNode
	value?: AstNode
}

interface RuleOptions {
	maxExportedProps?: number
	maxInternalProps?: number
}

interface RuleContext {
	options: readonly (RuleOptions | undefined)[]
	sourceCode: {
		getText: (node: AstNode) => string
	}
	report: (descriptor: { node: AstNode; message: string }) => void
}

interface SignatureThresholds {
	maxExportedProps: number
	maxInternalProps: number
}

interface CollectedLiteral {
	node: AstNode
	signatureKey: string
	memberCount: number
}

interface WalkContext {
	context: RuleContext
	maxProps: number
	isExported: boolean
	collected: CollectedLiteral[]
}

interface CheckContext {
	ruleContext: RuleContext
	exportedNames: ReadonlySet<string>
	thresholds: SignatureThresholds
}

const DEFAULT_MAX_EXPORTED_PROPS = 2
const DEFAULT_MAX_INTERNAL_PROPS = 2

const TYPE_CHILD_FIELDS: readonly (keyof AstNode)[] = [
	"typeAnnotation",
	"typeParameters",
	"typeArguments",
	"typeParameter",
	"elementType",
	"elementTypes",
	"types",
	"params",
	"returnType",
	"constraint",
	"default",
	"checkType",
	"extendsType",
	"trueType",
	"falseType",
	"argument"
]

function isNode(value: unknown): value is AstNode {
	return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
}

function isFunctionNode(node: unknown): boolean {
	return (
		isNode(node) &&
		(node.type === "FunctionDeclaration" ||
			node.type === "FunctionExpression" ||
			node.type === "ArrowFunctionExpression")
	)
}

function addNamedExportSpecifiers(stmt: AstNode, exported: Set<string>): void {
	if (!Array.isArray(stmt.specifiers)) {
		return
	}
	for (const spec of stmt.specifiers) {
		if (
			isNode(spec) &&
			spec.type === "ExportSpecifier" &&
			isNode(spec.local) &&
			spec.local.type === "Identifier" &&
			spec.local.name !== undefined
		) {
			exported.add(spec.local.name)
		}
	}
}

function collectExportedNames(program: AstNode): Set<string> {
	const exported = new Set<string>()
	if (!Array.isArray(program.body)) {
		return exported
	}
	for (const stmt of program.body) {
		if (!isNode(stmt)) {
			// Skip non-AST entries.
		} else if (stmt.type === "ExportNamedDeclaration" && !isNode(stmt.source)) {
			addNamedExportSpecifiers(stmt, exported)
		} else if (
			stmt.type === "ExportDefaultDeclaration" &&
			isNode(stmt.declaration) &&
			stmt.declaration.type === "Identifier" &&
			stmt.declaration.name !== undefined
		) {
			exported.add(stmt.declaration.name)
		}
	}
	return exported
}

function isExportedClassDeclaration(node: AstNode, exportedNames: ReadonlySet<string>): boolean {
	if (node.type !== "ClassDeclaration" || !isNode(node.parent)) {
		return false
	}
	if (node.parent.type === "ExportNamedDeclaration" || node.parent.type === "ExportDefaultDeclaration") {
		return true
	}
	return (
		node.parent.type === "Program" &&
		isNode(node.id) &&
		node.id.type === "Identifier" &&
		node.id.name !== undefined &&
		exportedNames.has(node.id.name)
	)
}

function isExportedFunction(node: AstNode, exportedNames: ReadonlySet<string>): boolean {
	const { parent } = node
	if (!isNode(parent)) {
		return false
	}
	if (parent.type === "ExportNamedDeclaration" || parent.type === "ExportDefaultDeclaration") {
		return true
	}
	if (
		node.type === "FunctionDeclaration" &&
		parent.type === "Program" &&
		isNode(node.id) &&
		node.id.type === "Identifier" &&
		node.id.name !== undefined
	) {
		return exportedNames.has(node.id.name)
	}
	if (parent.type === "VariableDeclarator" && parent.init === node) {
		const decl = parent.parent
		if (isNode(decl) && decl.type === "VariableDeclaration" && isNode(decl.parent)) {
			if (decl.parent.type === "ExportNamedDeclaration") {
				return true
			}
			if (
				decl.parent.type === "Program" &&
				isNode(parent.id) &&
				parent.id.type === "Identifier" &&
				parent.id.name !== undefined &&
				exportedNames.has(parent.id.name)
			) {
				return true
			}
		}
	}
	if (
		parent.type === "MethodDefinition" &&
		parent.value === node &&
		parent.accessibility !== "private" &&
		(!isNode(parent.key) || parent.key.type !== "PrivateIdentifier")
	) {
		const classBody = parent.parent
		const classNode = isNode(classBody) ? classBody.parent : undefined
		if (isNode(classBody) && classBody.type === "ClassBody" && isNode(classNode)) {
			return isExportedClassDeclaration(classNode, exportedNames)
		}
	}
	return false
}

function extractParamTypeNodes(param: AstNode): AstNode[] {
	if (param.type === "AssignmentPattern") {
		return isNode(param.left) ? extractParamTypeNodes(param.left) : []
	}
	if (param.type === "TSParameterProperty") {
		return isNode(param.parameter) ? extractParamTypeNodes(param.parameter) : []
	}
	return isNode(param.typeAnnotation) ? [param.typeAnnotation] : []
}

function countNamedMembers(literal: AstNode): number {
	const members = Array.isArray(literal.members) ? literal.members : []
	let count = 0
	for (const member of members) {
		if (isNode(member) && member.type !== "TSIndexSignature") {
			count += 1
		}
	}
	return count
}

function normalizeLiteralShape(literal: AstNode, getText: (node: AstNode) => string): string {
	const parts: string[] = []
	for (const member of Array.isArray(literal.members) ? literal.members : []) {
		if (isNode(member)) {
			const normalized = getText(member)
				.replaceAll(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "")
				.replaceAll(/\s+/gu, " ")
				.trim()
				.replace(/[;,]$/u, "")
			if (normalized.length > 0) {
				parts.push(normalized)
			}
		}
	}
	parts.sort()
	return `{${parts.join(";")}}`
}

function walkTypeNode(node: unknown, depth: number, walkCtx: WalkContext): void {
	if (!isNode(node) || isFunctionNode(node)) {
		return
	}
	if (node.type === "TSTypeLiteral") {
		const memberCount = countNamedMembers(node)
		if (memberCount === 0) {
			return
		}
		if (depth > 0) {
			walkCtx.context.report({
				node,
				message:
					"Avoid nested inline object types in function signatures; extract a named `interface` or `type` (keep it unexported unless imported externally)."
			})
			return
		}
		if (memberCount > walkCtx.maxProps) {
			const scopeLabel = walkCtx.isExported ? "exported" : "internal"
			walkCtx.context.report({
				node,
				message: `Inline object type in ${scopeLabel} function signature has ${memberCount} properties (max ${walkCtx.maxProps}); extract a named \`interface\` or \`type\` (keep it unexported unless imported externally).`
			})
			return
		}
		walkCtx.collected.push({
			node,
			signatureKey: normalizeLiteralShape(node, (target) => walkCtx.context.sourceCode.getText(target)),
			memberCount
		})
		for (const member of Array.isArray(node.members) ? node.members : []) {
			walkTypeNode(member, depth + 1, walkCtx)
		}
		return
	}

	for (const field of TYPE_CHILD_FIELDS) {
		const child = node[field]
		if (Array.isArray(child)) {
			for (const entry of child) {
				walkTypeNode(entry, depth, walkCtx)
			}
		} else {
			walkTypeNode(child, depth, walkCtx)
		}
	}
}

function checkFunctionSignature(node: AstNode, checkCtx: CheckContext): void {
	const isExported = isExportedFunction(node, checkCtx.exportedNames)
	const maxProps = isExported ? checkCtx.thresholds.maxExportedProps : checkCtx.thresholds.maxInternalProps
	const walkCtx: WalkContext = { context: checkCtx.ruleContext, maxProps, isExported, collected: [] }

	for (const param of Array.isArray(node.params) ? node.params : []) {
		if (isNode(param)) {
			for (const typeNode of extractParamTypeNodes(param)) {
				walkTypeNode(typeNode, 0, walkCtx)
			}
		}
	}
	walkTypeNode(node.returnType, 0, walkCtx)
	walkTypeNode(node.typeParameters, 0, walkCtx)

	const seen = new Map<string, AstNode>()
	for (const item of walkCtx.collected) {
		if (seen.has(item.signatureKey)) {
			checkCtx.ruleContext.report({
				node: item.node,
				message:
					"Duplicate inline object type in function signature; extract a shared named `interface` or `type` (keep it unexported unless imported externally)."
			})
		} else {
			seen.set(item.signatureKey, item.node)
		}
	}
}

const plugin = {
	meta: {
		name: "cantos"
	},
	rules: {
		"named-signature-types": {
			meta: {
				type: "suggestion",
				docs: {
					description:
						"Require named interfaces or type aliases for large, nested, or duplicated inline object types in function signatures."
				},
				schema: [
					{
						type: "object",
						properties: {
							maxExportedProps: { type: "integer", minimum: 0 },
							maxInternalProps: { type: "integer", minimum: 0 }
						},
						additionalProperties: false
					}
				]
			},
			create(context: RuleContext) {
				const [rawOptions] = context.options
				const thresholds: SignatureThresholds = {
					maxExportedProps: rawOptions?.maxExportedProps ?? DEFAULT_MAX_EXPORTED_PROPS,
					maxInternalProps: rawOptions?.maxInternalProps ?? DEFAULT_MAX_INTERNAL_PROPS
				}
				const exportedNames = new Set<string>()
				const functions: AstNode[] = []

				return {
					Program(node: AstNode) {
						for (const name of collectExportedNames(node)) {
							exportedNames.add(name)
						}
					},
					FunctionDeclaration(node: AstNode) {
						functions.push(node)
					},
					FunctionExpression(node: AstNode) {
						functions.push(node)
					},
					ArrowFunctionExpression(node: AstNode) {
						functions.push(node)
					},
					"Program:exit": () => {
						const checkCtx: CheckContext = { ruleContext: context, exportedNames, thresholds }
						for (const fn of functions) {
							checkFunctionSignature(fn, checkCtx)
						}
					}
				}
			}
		}
	}
}

export default plugin
