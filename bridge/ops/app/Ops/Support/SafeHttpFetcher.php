<?php

declare(strict_types=1);

namespace App\Ops\Support;

use Illuminate\Support\Facades\Http;
use RuntimeException;

final class SafeHttpFetcher
{
    public function __construct(
        private readonly UrlGuard $guard,
        private readonly ?\Closure $client = null,
    ) {}

    public function get(string $url): string
    {
        $current = $url;
        for ($attempt = 0; $attempt <= 3; $attempt++) {
            $this->guard->assertHttpUrl($current);
            if ($this->client !== null) {
                $result = ($this->client)($current);
                if (is_string($result)) return $result;
                if (is_array($result) && isset($result['body'])) return (string) $result['body'];
                throw new RuntimeException('استجابة جلب المصدر غير صالحة');
            }
            $response = Http::withOptions(['allow_redirects' => false])
                ->timeout(20)
                ->withHeaders(['Accept' => 'text/calendar, application/json;q=0.9, */*;q=0.1', 'User-Agent' => 'AlalamiaOps/1.0'])
                ->get($current);
            if (in_array($response->status(), [301, 302, 303, 307, 308], true)) {
                $location = $response->header('Location');
                if (! is_string($location) || $location === '') {
                    throw new RuntimeException('تحويل المصدر بدون عنوان');
                }
                $current = $this->resolve($current, $location);
                continue;
            }
            if (! $response->successful()) {
                throw new RuntimeException('تعذر جلب المصدر: HTTP ' . $response->status());
            }
            return $response->body();
        }
        throw new RuntimeException('عدد تحويلات المصدر كبير');
    }

    private function resolve(string $base, string $location): string
    {
        if (preg_match('#^https?://#i', $location)) return $location;
        $parts = parse_url($base);
        if (! is_array($parts) || empty($parts['scheme']) || empty($parts['host'])) {
            throw new RuntimeException('عنوان المصدر غير صالح');
        }
        $origin = $parts['scheme'] . '://' . $parts['host'] . (isset($parts['port']) ? ':' . $parts['port'] : '');
        if (str_starts_with($location, '/')) return $origin . $location;
        $path = $parts['path'] ?? '/';
        return $origin . rtrim(dirname($path), '/') . '/' . $location;
    }
}
