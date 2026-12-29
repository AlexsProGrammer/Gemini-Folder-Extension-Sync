import type { Prompt } from './store';

// Seed data for first run
export const SEED_PROMPTS: Partial<Prompt>[] = [
    {
        title: 'Summarize',
        content: 'Please summarize the following text into bullet points, capturing the key insights and main arguments:',
        tags: ['writing', 'summary'],
    },
    {
        title: 'Code Review',
        content: 'Review the following code for bugs, performance issues, and best practices. Suggest improvements with code examples:',
        tags: ['coding', 'review'],
    },
    {
        title: 'Bug Fix',
        content: 'I am encountering a bug. Here is the error message: "{{error}}". Here is the relevant code snippet: "{{code}}". Please analyze the root cause and provide a fix.',
        tags: ['coding', 'debug'],
    },
    {
        title: 'Email Polish',
        content: 'Rewrite the following email to be more professional and concise, while maintaining a friendly tone:',
        tags: ['writing', 'email'],
    }
];
