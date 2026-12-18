// Shared star requests. The list returns only repository ids (draft contract),
// and the update sends the explicit desired state, never a toggle.

export async function fetchStarredIds(signal?: AbortSignal): Promise<number[]> {
  const response = await fetch("/api/stars", { cache: "no-store", signal });
  if (!response.ok) throw new Error();
  const { projects } = await response.json();
  if (!Array.isArray(projects) ||
      !projects.every((project) =>
        typeof project?.id === "number" && Number.isSafeInteger(project.id) && project.id > 0)) {
    throw new Error();
  }
  return projects.map((project: { id: number }) => project.id);
}

export async function updateStar(repositoryId: number, starred: boolean): Promise<void> {
  const response = await fetch(`/api/repositories/${repositoryId}/star`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ starred }),
  });
  if (!response.ok) throw new Error();
}
