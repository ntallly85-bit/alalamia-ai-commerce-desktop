<?php

declare(strict_types=1);

namespace App\Ops\Support;

use InvalidArgumentException;

final class UrlGuard
{
    public function __construct(private readonly bool $allowPrivateHosts = false) {}

    public function assertHttpUrl(string $url): string
    {
        $url = trim($url);
        $parts = parse_url($url);
        if (! is_array($parts) || empty($parts['scheme']) || empty($parts['host'])) {
            throw new InvalidArgumentException('رابط المصدر غير صالح');
        }
        if (! in_array(strtolower((string) $parts['scheme']), ['http', 'https'], true)) {
            throw new InvalidArgumentException('رابط المصدر يجب أن يكون http أو https');
        }
        if (isset($parts['user']) || isset($parts['pass'])) {
            throw new InvalidArgumentException('رابط المصدر لا يقبل بيانات دخول');
        }
        $port = isset($parts['port']) ? (int) $parts['port'] : null;
        if ($port !== null && ! in_array($port, [80, 443], true)) {
            throw new InvalidArgumentException('منفذ المصدر غير مسموح');
        }
        $host = strtolower(trim((string) $parts['host'], '[]'));
        if (! $this->allowPrivateHosts && $this->isPrivateHost($host)) {
            throw new InvalidArgumentException('مصادر الشبكة الداخلية غير مسموحة');
        }
        return $url;
    }

    public function isPrivateHost(string $host): bool
    {
        $host = strtolower(trim($host, '[]'));
        if ($host === '' || $host === 'localhost' || str_ends_with($host, '.local') || str_ends_with($host, '.internal')) {
            return true;
        }
        $ip = filter_var($host, FILTER_VALIDATE_IP);
        if ($ip === false) {
            return false;
        }
        return filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) === false;
    }
}
