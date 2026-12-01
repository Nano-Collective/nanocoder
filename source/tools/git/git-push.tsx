/**
 * Git Push Tool
 * Push committed changes to a remote repository.
 */
import {Box, Text} from 'ink';
import React from 'react';
import {useTerminalWidth} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import type {ToolMetadata, ToolParameter} from '@/types/tool';
import {execGit} from '@/utils/git-exec';

export const GitPushMetadata: ToolMetadata = {
  name: 'git-push',
  description: 'Push committed changes to a remote repository.',
  category: 'git',
  parameters: {
    remote: {
      type: 'string',
      description: 'Remote name to push to.',
      default: 'origin',
    } as ToolParameter,
    branch: {
      type: 'string',
      description: 'Branch name to push.',
    } as ToolParameter,
    setUpstream: {
      type: 'boolean',
      description: 'Set upstream tracking branch (-u).',
      default: false,
    } as ToolParameter,
    force: {
      type: 'string',
      description: 'Force push mode: none | with-lease | true.',
      default: 'none',
    } as ToolParameter,
  },
};

export function GitPush({params}: {params: Record<string, unknown>}) {
  const theme = useTheme();
  const width = useTerminalWidth();

  const remote = String(params.remote ?? 'origin');
  const branch = params.branch ? String(params.branch) : '';
  const setUpstream = Boolean(params.setUpstream);
  const force = String(params.force ?? 'none');

  const args = ['push'];
  if (setUpstream) args.push('-u');
  if (force === 'with-lease') args.push('--force-with-lease');
  else if (force === 'true') args.push('--force');
  args.push(remote);
  if (branch) args.push(branch);

  const [result, setResult] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [running, setRunning] = React.useState(false);

  React.useEffect(() => {
    (async () => {
      setRunning(true);
      try {
        const out = await execGit(args);
        setResult(out);
      } catch (e: any) {
        setError(e?.message ?? String(e));
      } finally {
        setRunning(false);
      }
    })();
  }, []);

  const lines = [
    theme.muted(`$ git ${args.join(' ')}`),
    running ? theme.warning('Pushing...') : '',
    error ? theme.error(`Error: ${error}`) : '',
    result ? theme.success(result) : '',
  ].filter(Boolean);

  return (
    <Box flexDirection="column" width={width}>
      {lines.map((line, i) => (
        <Text key={i}>{line}</Text>
      ))}
    </Box>
  );
}
