async function sendEmail(to: string, subject: string, text: string): Promise<void> {
  const key = process.env.RESEND_API_KEY;
  if (!key?.trim()) throw new Error('邮件服务未配置，请联系管理员');

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM?.trim() || 'MoveMate <noreply@mail.dongban.xyz>',
        to: [to],
        subject,
        text,
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      throw new Error(`Resend HTTP ${response.status}: ${detail}`);
    }
    const result = await response.json() as { id?: unknown };
    if (typeof result.id !== 'string' || !result.id.trim()) throw new Error('Resend 未返回邮件 ID');
  } catch (error) {
    if (error instanceof Error && /^Resend /.test(error.message)) throw error;
    throw new Error(`发信请求失败: ${error instanceof Error ? error.message : '未知错误'}`);
  }
}

export function sendVerificationCode(to: string, code: string): Promise<void> {
  return sendEmail(to, 'MoveMate - 邮箱验证码', `你的验证码是 ${code}，5 分钟内有效。请勿转发。`);
}

export function sendGameEmail(
  to: string,
  subject: string,
  title: string,
  content: string,
  gameTitle: string,
  timeStr: string,
  locationStr: string,
): Promise<void> {
  return sendEmail(to, subject, [title, content, gameTitle, timeStr, locationStr].filter(Boolean).join('\n'));
}
