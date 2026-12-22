export interface AiAccessPolicyInput {
  nodeEnv?: string;
  guestStrictModeEnv?: string;
  serverGeminiApiKey?: string;
  developerAccessTokenEnv?: string;
  clientApiKeyHeader?: string;
  developerAccessTokenHeader?: string;
  hostHeader?: string;
  xForwardedHostHeader?: string;
}

export interface AiAccessPolicyResult {
  allowed: boolean;
  mode: 'byok' | 'developer_token' | 'ai_studio_dev_bypass' | 'guest_strict';
  apiKey: string | null;
  devAutoUnlock: boolean;
  guestStrictMode: boolean;
  reason:
    | 'client_byok'
    | 'developer_token'
    | 'ai_studio_dev_bypass'
    | 'guest_strict_blocked'
    | 'missing_server_key';
}

function normalizeHostValue(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const closeBracket = trimmed.indexOf(']');
    if (closeBracket !== -1) {
      return trimmed.slice(0, closeBracket + 1);
    }
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
}

export function isPrivateDevHost(rawHost?: string): boolean {
  if (!rawHost || !rawHost.trim()) return false;
  const parts = rawHost
    .split(',')
    .map((p) => normalizeHostValue(p))
    .filter(Boolean);
  if (parts.length === 0) return false;

  return parts.every((host) => {
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
      return true;
    }
    return /^ais-dev-[a-z0-9-]+\.run\.app$/.test(host) || /^ais-dev-[a-z0-9-]+(?:\.[a-z0-9-]+)*\.run\.app$/.test(host);
  });
}

export function isDevAutoUnlockEligible(input: {
  nodeEnv?: string;
  hostHeader?: string;
  xForwardedHostHeader?: string;
}): boolean {
  if (input.nodeEnv !== 'development') {
    return false;
  }

  const hasHost = Boolean(input.hostHeader && input.hostHeader.trim().length > 0);
  const hasForwardedHost = Boolean(
    input.xForwardedHostHeader && input.xForwardedHostHeader.trim().length > 0,
  );

  if (!hasHost && !hasForwardedHost) {
    return false;
  }
  if (hasHost && !isPrivateDevHost(input.hostHeader)) {
    return false;
  }
  if (hasForwardedHost && !isPrivateDevHost(input.xForwardedHostHeader)) {
    return false;
  }
  return true;
}

const ASCII_PRINTABLE_KEY_RE = /^[\x21-\x7E]+$/;

export function isValidAsciiApiKey(raw?: string): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  return trimmed.length > 0 && ASCII_PRINTABLE_KEY_RE.test(trimmed);
}

export function resolveAiAccessPolicy(input: AiAccessPolicyInput): AiAccessPolicyResult {
  const guestStrictMode = input.guestStrictModeEnv !== 'false';
  const devAutoUnlock = isDevAutoUnlockEligible({
    nodeEnv: input.nodeEnv,
    hostHeader: input.hostHeader,
    xForwardedHostHeader: input.xForwardedHostHeader,
  });

  const clientKey = input.clientApiKeyHeader?.trim() ?? '';
  if (clientKey.length > 0 && isValidAsciiApiKey(clientKey)) {
    return {
      allowed: true,
      mode: 'byok',
      apiKey: clientKey,
      devAutoUnlock,
      guestStrictMode,
      reason: 'client_byok',
    };
  }

  const serverKey = input.serverGeminiApiKey?.trim() ?? '';
  const expectedDevToken = input.developerAccessTokenEnv?.trim() ?? '';
  const providedDevToken = input.developerAccessTokenHeader?.trim() ?? '';

  if (expectedDevToken.length > 0 && providedDevToken.length > 0 && providedDevToken === expectedDevToken) {
    if (!serverKey) {
      return {
        allowed: false,
        mode: 'guest_strict',
        apiKey: null,
        devAutoUnlock,
        guestStrictMode,
        reason: 'missing_server_key',
      };
    }
    return {
      allowed: true,
      mode: 'developer_token',
      apiKey: serverKey,
      devAutoUnlock,
      guestStrictMode,
      reason: 'developer_token',
    };
  }

  if (devAutoUnlock) {
    if (!serverKey) {
      return {
        allowed: false,
        mode: 'guest_strict',
        apiKey: null,
        devAutoUnlock,
        guestStrictMode,
        reason: 'missing_server_key',
      };
    }
    return {
      allowed: true,
      mode: 'ai_studio_dev_bypass',
      apiKey: serverKey,
      devAutoUnlock,
      guestStrictMode,
      reason: 'ai_studio_dev_bypass',
    };
  }

  if (input.nodeEnv === 'production' || guestStrictMode) {
    return {
      allowed: false,
      mode: 'guest_strict',
      apiKey: null,
      devAutoUnlock: false,
      guestStrictMode,
      reason: 'guest_strict_blocked',
    };
  }

  if (!serverKey) {
    return {
      allowed: false,
      mode: 'guest_strict',
      apiKey: null,
      devAutoUnlock,
      guestStrictMode,
      reason: 'missing_server_key',
    };
  }

  return {
    allowed: false,
    mode: 'guest_strict',
    apiKey: null,
    devAutoUnlock: false,
    guestStrictMode,
    reason: 'guest_strict_blocked',
  };
}
