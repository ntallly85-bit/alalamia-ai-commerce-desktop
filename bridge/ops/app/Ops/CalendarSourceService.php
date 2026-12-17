<?php

declare(strict_types=1);

namespace App\Ops;

use App\Ops\Support\UrlGuard;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use InvalidArgumentException;
use RuntimeException;

final class CalendarSourceService
{
    private const SOURCE_TYPES = ['ics', 'json'];
    private const VERIFICATION_LEVELS = ['official', 'verified', 'community', 'manual'];
    private const DATE_STATUSES = ['pending_confirmation', 'confirmed', 'rejected'];

    public function __construct(
        private readonly ?string $connection = null,
        private readonly ?UrlGuard $guard = null,
    ) {}

    public function saveSource(array $input): array
    {
        $this->requireTables();
        $code = strtolower(trim((string) ($input['code'] ?? '')));
        $name = trim((string) ($input['name'] ?? ''));
        $url = trim((string) ($input['source_url'] ?? $input['url'] ?? ''));
        $type = strtolower(trim((string) ($input['source_type'] ?? $input['type'] ?? 'ics')));
        $level = strtolower(trim((string) ($input['verification_level'] ?? 'manual')));
        $license = trim((string) ($input['license'] ?? ''));

        if (! preg_match('/^[a-z0-9][a-z0-9_-]{2,80}$/', $code)) throw new InvalidArgumentException('معرّف المصدر غير صالح');
        if ($name === '') throw new InvalidArgumentException('اسم المصدر مطلوب');
        if (! in_array($type, self::SOURCE_TYPES, true)) throw new InvalidArgumentException('نوع المصدر يجب أن يكون ics أو json');
        if (! in_array($level, self::VERIFICATION_LEVELS, true)) throw new InvalidArgumentException('مستوى التحقق غير مدعوم');
        if ($level === 'official' && $license === '') throw new InvalidArgumentException('المصدر الرسمي يحتاج ترخيصًا واضحًا');
        $url = ($this->guard ?? new UrlGuard())->assertHttpUrl($url);

        $country = strtoupper(trim((string) ($input['country'] ?? '')));
        if ($country !== '' && ! preg_match('/^[A-Z]{2}$/', $country)) throw new InvalidArgumentException('رمز الدولة يجب أن يكون حرفين');

        $now = now();
        DB::connection($this->connection)->table('ops_calendar_sources')->updateOrInsert(
            ['code' => $code],
            [
                'name' => $name,
                'country' => $country === '' ? null : $country,
                'source_url' => $url,
                'source_type' => $type,
                'license' => $license === '' ? null : $license,
                'verification_level' => $level,
                'enabled' => (bool) ($input['enabled'] ?? true),
                'updated_at' => $now,
                'created_at' => $now,
            ]
        );
        return $this->getSource($code);
    }

    public function listSources(bool $enabledOnly = false): array
    {
        $this->requireTables();
        $query = DB::connection($this->connection)->table('ops_calendar_sources');
        if ($enabledOnly) $query->where('enabled', true);
        return $query->orderBy('name')->get()->map(fn ($row): array => (array) $row)->all();
    }

    public function getSource(int|string $source): array
    {
        $this->requireTables();
        $query = DB::connection($this->connection)->table('ops_calendar_sources');
        is_numeric($source) ? $query->where('id', (int) $source) : $query->where('code', (string) $source);
        $row = $query->first();
        if (! $row) throw new RuntimeException('مصدر التقويم غير موجود');
        return (array) $row;
    }

    public function saveEvents(int $sourceId, array $events): array
    {
        $this->requireTables();
        $source = $this->getSource($sourceId);
        $now = now();
        $saved = 0;
        $skipped = 0;
        foreach ($events as $event) {
            if (! is_array($event)) { $skipped++; continue; }
            $name = trim((string) ($event['name'] ?? $event['summary'] ?? ''));
            $start = $this->date($event['start_date'] ?? $event['start'] ?? $event['dtstart'] ?? null);
            if ($name === '' || $start === null) { $skipped++; continue; }
            $end = $this->date($event['end_date'] ?? $event['end'] ?? $event['dtend'] ?? null);
            $externalId = trim((string) ($event['external_id'] ?? $event['uid'] ?? ''));
            if ($externalId === '') {
                $externalId = hash('sha256', $sourceId . '|' . $name . '|' . $start . '|' . ($event['calendar_type'] ?? 'gregorian'));
            }
            $sourceUrl = $this->safeUrl($event['source_url'] ?? $event['url'] ?? null) ?? $source['source_url'];
            $dateStatus = in_array($event['date_status'] ?? null, self::DATE_STATUSES, true)
                ? (string) $event['date_status']
                : 'pending_confirmation';
            if ($dateStatus === 'confirmed') $dateStatus = 'pending_confirmation';

            DB::connection($this->connection)->table('ops_calendar_events')->updateOrInsert(
                ['source_id' => $sourceId, 'external_id' => $externalId],
                [
                    'name' => $name,
                    'country' => $source['country'] ?? null,
                    'start_date' => $start,
                    'end_date' => $end,
                    'calendar_type' => (string) ($event['calendar_type'] ?? $event['calendar'] ?? 'gregorian'),
                    'date_status' => $dateStatus,
                    'source_reference' => (string) ($event['source_reference'] ?? $event['uid'] ?? $externalId),
                    'source_url' => $sourceUrl,
                    'fetched_at' => $now,
                    'metadata_json' => json_encode($event['metadata'] ?? [], JSON_UNESCAPED_UNICODE),
                    'updated_at' => $now,
                    'created_at' => $now,
                ]
            );
            $saved++;
        }
        return ['source_id' => $sourceId, 'saved' => $saved, 'skipped' => $skipped, 'fetched_at' => $now->toIso8601String()];
    }

    public function sync(int $sourceId, callable $fetch): array
    {
        $source = $this->getSource($sourceId);
        if (! $source['enabled']) throw new RuntimeException('المصدر غير نشط');
        try {
            $body = $fetch($source['source_url']);
            if (! is_string($body)) throw new RuntimeException('استجابة المصدر غير صالحة');
            $events = $source['source_type'] === 'json' ? $this->parseJson($body) : $this->parseIcs($body);
            $result = $this->saveEvents($sourceId, $events);
            DB::connection($this->connection)->table('ops_calendar_sources')->where('id', $sourceId)->update([
                'last_checked_at' => now(),
                'last_checksum' => hash('sha256', $body),
                'last_error' => null,
                'updated_at' => now(),
            ]);
            return $result + ['source_code' => $source['code']];
        } catch (\Throwable $error) {
            DB::connection($this->connection)->table('ops_calendar_sources')->where('id', $sourceId)->update([
                'last_checked_at' => now(),
                'last_error' => mb_substr($error->getMessage(), 0, 1000),
                'updated_at' => now(),
            ]);
            throw $error;
        }
    }

    public function listEvents(array $filters = []): array
    {
        $this->requireTables();
        $query = DB::connection($this->connection)->table('ops_calendar_events');
        if (isset($filters['source_id'])) $query->where('source_id', (int) $filters['source_id']);
        if (isset($filters['country'])) $query->where('country', strtoupper((string) $filters['country']));
        if (isset($filters['date_status'])) $query->where('date_status', (string) $filters['date_status']);
        if (isset($filters['from'])) $query->where('start_date', '>=', (string) $filters['from']);
        if (isset($filters['to'])) $query->where('start_date', '<=', (string) $filters['to']);
        $limit = min(1000, max(1, (int) ($filters['limit'] ?? 100)));
        return $query->orderBy('start_date')->limit($limit)->get()->map(fn ($row): array => (array) $row)->all();
    }

    public function confirmEvent(int $eventId, string $sourceUrl, ?int $employeeId = null): array
    {
        $this->requireTables();
        $url = ($this->guard ?? new UrlGuard())->assertHttpUrl($sourceUrl);
        $row = DB::connection($this->connection)->table('ops_calendar_events')->where('id', $eventId)->first();
        if (! $row) throw new RuntimeException('المناسبة غير موجودة');
        $metadata = json_decode((string) ($row->metadata_json ?? '{}'), true);
        if (! is_array($metadata)) $metadata = [];
        $metadata['confirmed_by'] = $employeeId;
        $metadata['confirmed_at'] = now()->toIso8601String();
        DB::connection($this->connection)->table('ops_calendar_events')->where('id', $eventId)->update([
            'date_status' => 'confirmed',
            'source_url' => $url,
            'metadata_json' => json_encode($metadata, JSON_UNESCAPED_UNICODE),
            'updated_at' => now(),
        ]);
        return (array) DB::connection($this->connection)->table('ops_calendar_events')->where('id', $eventId)->first();
    }

    private function requireTables(): void
    {
        foreach (['ops_calendar_sources', 'ops_calendar_events'] as $table) {
            if (! Schema::connection($this->connection)->hasTable($table)) {
                throw new RuntimeException("جدول {$table} غير موجود. شغّل migrations الخاصة بـ ops أولًا.");
            }
        }
    }

    private function safeUrl(mixed $value): ?string
    {
        $text = trim((string) ($value ?? ''));
        if ($text === '') return null;
        try {
            return ($this->guard ?? new UrlGuard())->assertHttpUrl($text);
        } catch (\Throwable) {
            return null;
        }
    }

    private function date(mixed $value): ?string
    {
        if ($value instanceof \DateTimeInterface) return $value->format('Y-m-d');
        $text = trim((string) ($value ?? ''));
        if ($text === '') return null;
        if (preg_match('/^(\d{4})(\d{2})(\d{2})(?:T|$)/', $text, $match)) {
            return checkdate((int) $match[2], (int) $match[3], (int) $match[1])
                ? $match[1] . '-' . $match[2] . '-' . $match[3]
                : null;
        }
        if (preg_match('/^(\d{4})-(\d{2})-(\d{2})/', $text, $match)) {
            return checkdate((int) $match[2], (int) $match[3], (int) $match[1]) ? $match[1] . '-' . $match[2] . '-' . $match[3] : null;
        }
        $timestamp = strtotime($text);
        return $timestamp === false ? null : date('Y-m-d', $timestamp);
    }

    private function parseJson(string $body): array
    {
        $data = json_decode($body, true);
        if (! is_array($data)) throw new RuntimeException('JSON المصدر غير صالح');
        if (isset($data['events']) && is_array($data['events'])) return $data['events'];
        return array_is_list($data) ? $data : [];
    }

    private function parseIcs(string $body): array
    {
        $text = str_replace(["\r\n", "\r"], "\n", $body);
        $text = preg_replace("/\n[ \t]/", '', $text) ?? $text;
        $events = [];
        $current = null;
        foreach (explode("\n", $text) as $line) {
            $line = trim($line);
            if ($line === 'BEGIN:VEVENT') { $current = []; continue; }
            if ($line === 'END:VEVENT') {
                if (is_array($current)) {
                    $event = [
                        'name' => $current['SUMMARY'] ?? '',
                        'external_id' => $current['UID'] ?? '',
                        'start_date' => $current['DTSTART'] ?? null,
                        'end_date' => $current['DTEND'] ?? null,
                        'calendar_type' => strtolower($current['CALSCALE'] ?? 'gregorian'),
                        'source_url' => $current['URL'] ?? null,
                        'source_reference' => $current['UID'] ?? $current['URL'] ?? null,
                        'metadata' => ['description' => $current['DESCRIPTION'] ?? null, 'categories' => $current['CATEGORIES'] ?? null],
                    ];
                    if ($event['name'] !== '' && $event['start_date'] !== null) $events[] = $event;
                }
                $current = null;
                continue;
            }
            if (! is_array($current) || ! str_contains($line, ':')) continue;
            [$key, $value] = explode(':', $line, 2);
            $key = strtoupper(trim(explode(';', $key, 2)[0]));
            $current[$key] = $this->unescapeIcs($value);
        }
        return $events;
    }

    private function unescapeIcs(string $value): string
    {
        return str_replace(['\\n', '\\N', '\\,', '\\;', '\\\\'], ["\n", "\n", ',', ';', '\\'], $value);
    }
}
