/**
 * A workflow module whose compiled output depends on its tsconfig.
 */
function h(tag: string): string {
  return tag;
}

export async function jsxWorkflow(): Promise<string> {
  return <div />;
}
