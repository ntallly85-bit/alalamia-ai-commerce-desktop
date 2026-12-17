<?php

declare(strict_types=1);

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('ops_restock_notifications', function (Blueprint $table): void {
            $table->id();
            $table->unsignedBigInteger('movement_id')->index();
            $table->unsignedBigInteger('restock_product_id')->index();
            $table->unsignedBigInteger('restock_customer_id')->nullable();
            $table->unsignedBigInteger('customer_id')->nullable()->index();
            $table->unsignedBigInteger('product_id')->index();
            $table->string('variant', 191)->nullable();
            $table->string('status', 30)->default('recorded');
            $table->timestamp('notified_at')->nullable();
            $table->timestamps();
            $table->unique(['movement_id', 'restock_customer_id'], 'ops_restock_notifications_movement_customer');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('ops_restock_notifications');
    }
};
