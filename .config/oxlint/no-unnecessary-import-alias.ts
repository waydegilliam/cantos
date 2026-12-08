interface IdentifierNode {
	type: "Identifier"
	name: string
}

interface LiteralNode {
	type: "Literal"
	value: string
}

interface ImportSpecifierNode {
	type: "ImportSpecifier"
	imported: IdentifierNode | LiteralNode
	local: IdentifierNode
}

interface TypeNameNode {
	type: string
	name?: string
	left?: unknown
}

interface TypeReferenceNode {
	typeName: TypeNameNode
}

interface TypeQueryNode {
	exprName: TypeNameNode
}

interface HeritageNode {
	expression: TypeNameNode
}

interface NamedDeclarationNode {
	id?: IdentifierNode | LiteralNode
}

interface TypeParameterNode {
	name: IdentifierNode
}

interface ScopeVariable {
	references: readonly unknown[]
}

interface ScopeReference {
	identifier: { name: string }
}

interface Scope {
	type: string
	set: ReadonlyMap<string, ScopeVariable>
	through: readonly ScopeReference[]
}

interface RuleContext {
	sourceCode: {
		scopeManager?: {
			scopes: readonly Scope[]
			globalScope?: Scope
		}
	}
	report: (descriptor: { node: ImportSpecifierNode; message: string }) => void
}

const RESERVED_WORDS = new Set([
	"arguments",
	"await",
	"break",
	"case",
	"catch",
	"class",
	"const",
	"continue",
	"debugger",
	"default",
	"delete",
	"do",
	"else",
	"enum",
	"eval",
	"export",
	"extends",
	"false",
	"finally",
	"for",
	"function",
	"if",
	"implements",
	"import",
	"in",
	"instanceof",
	"interface",
	"let",
	"new",
	"null",
	"package",
	"private",
	"protected",
	"public",
	"return",
	"static",
	"super",
	"switch",
	"this",
	"throw",
	"true",
	"try",
	"typeof",
	"var",
	"void",
	"while",
	"with",
	"yield"
])

function rootIdentifierName(node: TypeNameNode): string | undefined {
	let current: unknown = node
	while (typeof current === "object" && current !== null && "type" in current) {
		if (current.type === "Identifier" && "name" in current && typeof current.name === "string") {
			return current.name
		}
		if (current.type === "TSQualifiedName" && "left" in current) {
			current = current.left
		} else {
			return undefined
		}
	}
	return undefined
}

function collectScopeCollisions(context: RuleContext): Set<string> {
	const collisions = new Set<string>()
	const { scopeManager } = context.sourceCode
	if (!scopeManager) {
		return collisions
	}

	for (const scope of scopeManager.scopes) {
		if (scope.type !== "global") {
			for (const name of scope.set.keys()) {
				collisions.add(name)
			}
		}
	}

	const { globalScope } = scopeManager
	if (globalScope) {
		for (const [name, variable] of globalScope.set) {
			if (variable.references.length > 0) {
				collisions.add(name)
			}
		}
		for (const ref of globalScope.through) {
			collisions.add(ref.identifier.name)
		}
	}

	return collisions
}

function reportUnnecessaryAliases(
	context: RuleContext,
	specifiers: readonly { node: ImportSpecifierNode; importedName: string }[],
	state: { importNameCounts: ReadonlyMap<string, number>; typeCollisions: ReadonlySet<string> }
): void {
	if (specifiers.length === 0) {
		return
	}
	const scopeCollisions = collectScopeCollisions(context)
	for (const { node, importedName } of specifiers) {
		const hasCollision =
			(state.importNameCounts.get(importedName) ?? 0) > 1 ||
			scopeCollisions.has(importedName) ||
			state.typeCollisions.has(importedName)
		if (!hasCollision) {
			context.report({
				node,
				message: `Unnecessary import alias '${node.local.name}' for '${importedName}'; '${importedName}' does not collide in this file.`
			})
		}
	}
}

const plugin = {
	meta: {
		name: "cantos"
	},
	rules: {
		"no-unnecessary-import-alias": {
			meta: {
				type: "suggestion",
				docs: {
					description: "Disallow import aliases unless the imported name collides in the file."
				}
			},
			create(context: RuleContext) {
				const specifiers: { node: ImportSpecifierNode; importedName: string }[] = []
				const importNameCounts = new Map<string, number>()
				const typeCollisions = new Set<string>()

				const recordDeclarationId = (node: NamedDeclarationNode) => {
					if (node.id?.type === "Identifier") {
						typeCollisions.add(node.id.name)
					}
				}

				const recordTypeRoot = (node: TypeNameNode) => {
					const name = rootIdentifierName(node)
					if (name !== undefined) {
						typeCollisions.add(name)
					}
				}

				return {
					ImportSpecifier(node: ImportSpecifierNode) {
						if (node.imported.type !== "Identifier") {
							return
						}
						const importedName = node.imported.name
						importNameCounts.set(importedName, (importNameCounts.get(importedName) ?? 0) + 1)
						if (importedName !== node.local.name && !RESERVED_WORDS.has(importedName)) {
							specifiers.push({ node, importedName })
						}
					},
					TSTypeReference: (node: TypeReferenceNode) => recordTypeRoot(node.typeName),
					TSTypeQuery: (node: TypeQueryNode) => recordTypeRoot(node.exprName),
					TSInterfaceHeritage: (node: HeritageNode) => recordTypeRoot(node.expression),
					TSClassImplements: (node: HeritageNode) => recordTypeRoot(node.expression),
					TSInterfaceDeclaration: recordDeclarationId,
					TSTypeAliasDeclaration: recordDeclarationId,
					TSEnumDeclaration: recordDeclarationId,
					TSModuleDeclaration: recordDeclarationId,
					TSTypeParameter: (node: TypeParameterNode) => typeCollisions.add(node.name.name),
					"Program:exit": () =>
						reportUnnecessaryAliases(context, specifiers, { importNameCounts, typeCollisions })
				}
			}
		}
	}
}

export default plugin
