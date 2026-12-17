<?php

declare(strict_types=1);

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('ops_inventory_movements', function (Blueprint $table): void {
            $table->id();
            $table->unsignedBigInteger('product_id')->index();
            $table->string('variant', 191)->nullable();
            $table->integer('quantity_before')->nullable();
            $table->integer('quantity_after')->nullable();
            $table->integer('quantity_delta')->default(0);
            $table->string('movement_type', 40)->default('snapshot_delta')->index();
            $table->string('reference_type', 40)->nullable();
            $table->string('reference_id', 64)->nullable();
            $table->string('reason', 191)->nullable();
            $table->timestamp('occurred_at')->index();
            $table->text('metadata_json')->nullable();
            $table->timestamps();
            $table->index(['product_id', 'variant', 'occurred_at'], 'ops_inventory_movements_product_variant_time');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('ops_inventory_movements');
    }
};
