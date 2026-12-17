<?php

declare(strict_types=1);

namespace App\Ops;

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * Read-only inventory and restock demand reader.
 * It never updates or deletes original store rows.
 */
final class InventoryReader
{
    public function __construct(private readonly ?string $connection = null) {}

    public function movements(array $filters = []): array
    {
        $query = DB::connection($this->connection)->table('ops_inventory_movements');
        if (isset($filters['product_id'])) $query->where('product_id', (int) $filters['product_id']);
        if (isset($filters['variant'])) $query->where('variant', (string) $filters['variant']);
        if (isset($filters['movement_type'])) $query->where('movement_type', (string) $filters['movement_type']);
        if (isset($filters['from'])) $query->where('occurred_at', '>=', (string) $filters['from']);
        if (isset($filters['to'])) $query->where('occurred_at', '<=', (string) $filters['to']);
        $limit = min(1000, max(1, (int) ($filters['limit'] ?? 100)));
        return $query->orderByDesc('occurred_at')->orderByDesc('id')->limit($limit)->get()->map(fn ($row): array => (array) $row)->all();
    }

    public function backInStock(array $filters = []): array
    {
        $query = DB::connection($this->connection)->table('ops_inventory_movements')
            ->where('quantity_before', '<=', 0)
            ->where('quantity_after', '>', 0);
        if (isset($filters['product_id'])) $query->where('product_id', (int) $filters['product_id']);
        if (isset($filters['variant'])) $query->where('variant', (string) $filters['variant']);
        $limit = min(1000, max(1, (int) ($filters['limit'] ?? 100)));
        return $query->orderByDesc('occurred_at')->orderByDesc('id')->limit($limit)->get()->map(fn ($row): array => (array) $row)->all();
    }

    public function restockDemand(?int $productId = null): array
    {
        $db = DB::connection($this->connection);
        $schema = Schema::connection($this->connection);
        if (! $schema->hasTable('restock_products') || ! $schema->hasTable('restock_product_customers')) {
            return [];
        }
        $query = $db->table('restock_products as rp')
            ->join('restock_product_customers as rpc', 'rpc.restock_product_id', '=', 'rp.id')
            ->leftJoin('products as p', 'p.id', '=', 'rp.product_id')
            ->select([
                'rp.id as restock_product_id',
                'rpc.id as restock_customer_id',
                'rp.product_id',
                'rp.variant',
                'rpc.customer_id',
                'rp.created_at as requested_at',
                'p.name as product_name',
            ]);
        if ($schema->hasTable('users')) {
            $query->leftJoin('users as u', 'u.id', '=', 'rpc.customer_id');
            $query->addSelect('u.phone as phone');
            $userColumns = $schema->getColumnListing('users');
            if (in_array('name', $userColumns, true)) {
                $query->addSelect('u.name as customer_name');
            } elseif (in_array('f_name', $userColumns, true) && in_array('l_name', $userColumns, true)) {
                $query->addSelect($db->raw("TRIM(CONCAT(COALESCE(u.f_name,''), ' ', COALESCE(u.l_name,''))) as customer_name"));
            }
        }
        if ($productId !== null) $query->where('rp.product_id', $productId);
        return $query->orderByDesc('rp.id')->limit(1000)->get()->map(fn ($row): array => (array) $row)->all();
    }

    public function unnotifiedBackInStock(?int $productId = null, int $limit = 100): array
    {
        $db = DB::connection($this->connection);
        $transitions = $this->backInStock(array_filter(['product_id' => $productId, 'limit' => $limit]));
        if ($transitions === []) return [];
        $demand = $this->restockDemand($productId);
        $byProduct = [];
        foreach ($demand as $row) {
            $byProduct[(int) $row['product_id']][] = $row;
        }
        $result = [];
        foreach ($transitions as $movement) {
            foreach ($byProduct[(int) $movement['product_id']] ?? [] as $request) {
                $variant = $movement['variant'] ?? null;
                if ($variant !== null && ($request['variant'] ?? null) !== null && (string) $request['variant'] !== (string) $variant) continue;
                $exists = $db->table('ops_restock_notifications')
                    ->where('movement_id', (int) $movement['id'])
                    ->where('restock_customer_id', (int) $request['restock_customer_id'])
                    ->exists();
                if ($exists) continue;
                $result[] = ['movement' => $movement, 'request' => $request];
            }
        }
        return $result;
    }

    public function markNotified(int $movementId, int $restockCustomerId, string $status = 'recorded'): array
    {
        $db = DB::connection($this->connection);
        $movement = $db->table('ops_inventory_movements')->where('id', $movementId)->first();
        if (! $movement) throw new \RuntimeException('حركة المخزون غير موجودة');
        $request = $db->table('restock_product_customers as rpc')
            ->join('restock_products as rp', 'rp.id', '=', 'rpc.restock_product_id')
            ->where('rpc.id', $restockCustomerId)
            ->select(['rpc.id as restock_customer_id', 'rpc.customer_id', 'rp.id as restock_product_id', 'rp.product_id', 'rp.variant'])
            ->first();
        if (! $request) throw new \RuntimeException('طلب الإشعار غير موجود');

        $now = now();
        $db->table('ops_restock_notifications')->updateOrInsert(
            ['movement_id' => $movementId, 'restock_customer_id' => $restockCustomerId],
            [
                'restock_product_id' => (int) $request->restock_product_id,
                'customer_id' => $request->customer_id === null ? null : (int) $request->customer_id,
                'product_id' => (int) $request->product_id,
                'variant' => $request->variant,
                'status' => $status,
                'notified_at' => $now,
                'updated_at' => $now,
                'created_at' => $now,
            ]
        );
        return (array) $db->table('ops_restock_notifications')
            ->where('movement_id', $movementId)
            ->where('restock_customer_id', $restockCustomerId)
            ->first();
    }

    public function notifications(int $limit = 100): array
    {
        $db = DB::connection($this->connection);
        $schema = Schema::connection($this->connection);
        if (! $schema->hasTable('ops_restock_notifications')) return [];
        $query = $db->table('ops_restock_notifications as n')
            ->leftJoin('products as p', 'p.id', '=', 'n.product_id')
            ->select([
                'n.id',
                'n.movement_id',
                'n.restock_customer_id',
                'n.customer_id',
                'n.product_id',
                'n.variant',
                'n.status',
                'n.notified_at',
                'n.created_at',
                'p.name as product_name',
            ]);
        if ($schema->hasTable('users')) {
            $query->leftJoin('users as u', 'u.id', '=', 'n.customer_id');
            $query->addSelect('u.phone as phone');
            $userColumns = $schema->getColumnListing('users');
            if (in_array('name', $userColumns, true)) {
                $query->addSelect('u.name as customer_name');
            } elseif (in_array('f_name', $userColumns, true) && in_array('l_name', $userColumns, true)) {
                $query->addSelect($db->raw("TRIM(CONCAT(COALESCE(u.f_name,''), ' ', COALESCE(u.l_name,''))) as customer_name"));
            }
        }
        $limit = min(1000, max(1, $limit));
        return $query->orderByDesc('n.id')->limit($limit)->get()->map(fn ($row): array => (array) $row)->all();
    }

    public function stats(): array
    {
        $db = DB::connection($this->connection);
        return [
            'snapshots' => $db->table('ops_inventory_snapshots')->count(),
            'movements' => $db->table('ops_inventory_movements')->count(),
            'back_in_stock' => $db->table('ops_inventory_movements')->where('quantity_before', '<=', 0)->where('quantity_after', '>', 0)->count(),
            'restock_demand' => Schema::connection($this->connection)->hasTable('restock_product_customers')
                ? $db->table('restock_product_customers')->count()
                : 0,
        ];
    }
}
