import { expect, it } from 'vitest';
import { renderProjectsSection } from '../src/content/ui/projectsPanel';

it('renders nested containers and their chats in pinned-then-sorted order', () => {
  const project = (id: string, parentId: string | null, sortIndex: number, isPinned = false) =>
    ({ id, name: id, icon: 'default', kind: 'project', parentId, sortIndex, isPinned }) as never;
  const chat = (id: string, projectId: string, updatedAt: number, isPinned = false) =>
    [id, { conversationId: id, title: id, projectId, updatedAt, isPinned, lastUrl: `/app/${id}` }] as const;

  document.body.innerHTML = renderProjectsSection(
    [project('second', null, 1), project('first', null, 0), project('sub', 'first', 0), project('pinned', null, 2, true)],
    new Map([chat('old', 'sub', 1), chat('new', 'sub', 2), chat('top', 'sub', 0, true), chat('other', 'second', 1)]),
    new Set(),
    'project'
  );

  const ids = (attribute: string, selector: string) =>
    Array.from(document.querySelectorAll(selector), (node) => node.getAttribute(attribute));
  expect(ids('data-gp-project-id', '.gp-project')).toEqual(['pinned', 'first', 'sub', 'second']);
  expect(ids('data-gp-chat-id', '.gp-chat-row')).toEqual(['top', 'new', 'old', 'other']);
});
