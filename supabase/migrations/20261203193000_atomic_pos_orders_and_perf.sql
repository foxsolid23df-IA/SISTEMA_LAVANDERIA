-- ==========================================================================
-- MIGRACIÓN: Creación atómica e idempotente de órdenes POS + Optimización DB
-- Fecha: 2026-12-03
-- ==========================================================================
-- Objetivos:
-- 1. Evitar quema de folios y órdenes huérfanas sin partidas ante microcortes
--    de red (ej. Starlink) unificando folio + cabecera + items + stock en una
--    sola transacción PostgreSQL (create_pos_order) con llave de idempotencia.
-- 2. Garantizar unicidad de folios activos por negocio e idempotencia por request.
-- 3. Acelerar búsquedas de clientes (pg_trgm), tipos de cambio y políticas RLS
--    usando InitPlan ((select auth.uid())).
-- 4. 100% retrocompatible con clientes anteriores (next_folio sigue disponible).
-- ==========================================================================

-- 1. Extensión para búsquedas rápidas ILIKE en clientes
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 2. Columna de idempotencia en orders (nullable para compatibilidad retroactiva)
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS client_request_id UUID;

-- 3. Índices únicos de idempotencia y de folio activo por comercio
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_user_client_req_unique
  ON public.orders (user_id, client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_user_folio_active_unique
  ON public.orders (user_id, folio)
  WHERE deleted_at IS NULL AND folio IS NOT NULL;

-- 4. Índices de rendimiento para POS y búsquedas frecuentes
CREATE INDEX IF NOT EXISTS idx_customers_name_trgm
  ON public.customers USING gin (name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_customers_phone_trgm
  ON public.customers USING gin (phone gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_exchange_rates_user_currency_active
  ON public.exchange_rates (user_id, currency_code, is_active, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_business_settings_user_id
  ON public.business_settings (user_id);

-- 5. Asegurar publicación Realtime en products para sincronización multicaja con caché
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.products;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- 6. RPC Transaccional e Idempotente: create_pos_order(p_payload jsonb)
CREATE OR REPLACE FUNCTION public.create_pos_order(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID;
  v_client_request_id UUID := NULL;
  v_items JSONB;
  v_existing_order public.orders%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_new_folio BIGINT;
  v_max_existing_folio BIGINT;
  v_assigned_staff_id BIGINT := NULL;
  v_created_by_staff_id BIGINT := NULL;
  v_cash_session_id BIGINT := NULL;
  v_customer_id UUID := NULL;
  v_promised_at TIMESTAMPTZ := NULL;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'No authenticated user';
  END IF;

  IF p_payload IS NULL THEN
    RAISE EXCEPTION 'Order payload is required';
  END IF;

  IF NULLIF(BTRIM(p_payload->>'client_request_id'), '') IS NOT NULL THEN
    v_client_request_id := (BTRIM(p_payload->>'client_request_id'))::uuid;
  END IF;

  -- Serializar creación de órdenes por comercio para evitar condiciones de carrera
  -- entre reintentos simultáneos y asignación de folios.
  PERFORM pg_advisory_xact_lock(hashtext(v_user_id::text));

  -- Idempotencia: si este client_request_id ya fue procesado, devolver la misma orden
  -- sin quemar otro folio ni duplicar cobro/inventario.
  IF v_client_request_id IS NOT NULL THEN
    SELECT *
    INTO v_existing_order
    FROM public.orders
    WHERE user_id = v_user_id
      AND client_request_id = v_client_request_id
      AND deleted_at IS NULL
    LIMIT 1;

    IF FOUND THEN
      RETURN to_jsonb(v_existing_order);
    END IF;
  END IF;

  -- Validar que existan partidas antes de tocar el contador de folios
  v_items := p_payload->'items';
  IF v_items IS NULL OR jsonb_typeof(v_items) <> 'array' OR jsonb_array_length(v_items) = 0 THEN
    RAISE EXCEPTION 'La orden debe contener al menos un artículo o servicio';
  END IF;

  -- Parseo seguro de llaves foráneas opcionales
  IF NULLIF(BTRIM(p_payload->>'customer_id'), '') IS NOT NULL THEN
    v_customer_id := (BTRIM(p_payload->>'customer_id'))::uuid;
  END IF;

  IF (p_payload->>'cash_session_id') ~ '^[0-9]+$' THEN
    v_cash_session_id := (p_payload->>'cash_session_id')::bigint;
  END IF;

  IF (p_payload->>'created_by_staff_id') ~ '^[0-9]+$' THEN
    v_created_by_staff_id := (p_payload->>'created_by_staff_id')::bigint;
  END IF;

  IF (p_payload->>'assigned_staff_id') ~ '^[0-9]+$' THEN
    v_assigned_staff_id := (p_payload->>'assigned_staff_id')::bigint;
  END IF;

  IF NULLIF(BTRIM(p_payload->>'promised_at'), '') IS NOT NULL THEN
    v_promised_at := (BTRIM(p_payload->>'promised_at'))::timestamptz;
  END IF;

  -- Obtener siguiente folio dentro de LA MISMA transacción (si algo falla abajo, hace ROLLBACK)
  SELECT COALESCE(MAX(folio), 0)
  INTO v_max_existing_folio
  FROM public.orders
  WHERE user_id = v_user_id;

  SELECT last_folio
  INTO v_new_folio
  FROM public.folio_counters
  WHERE user_id = v_user_id
  FOR UPDATE;

  IF FOUND AND v_new_folio IS NOT NULL THEN
    v_new_folio := GREATEST(v_new_folio, v_max_existing_folio) + 1;
    UPDATE public.folio_counters
    SET last_folio = v_new_folio,
        updated_at = NOW()
    WHERE user_id = v_user_id;
  ELSE
    v_new_folio := v_max_existing_folio + 1;
    INSERT INTO public.folio_counters (user_id, last_folio, updated_at)
    VALUES (v_user_id, v_new_folio, NOW())
    ON CONFLICT (user_id) DO UPDATE
    SET last_folio = GREATEST(public.folio_counters.last_folio + 1, EXCLUDED.last_folio),
        updated_at = NOW()
    RETURNING last_folio INTO v_new_folio;
  END IF;

  -- Insertar cabecera de la orden
  INSERT INTO public.orders (
    user_id,
    customer_id,
    total,
    paid_amount,
    discount,
    status,
    payment_status,
    payment_method,
    notes,
    promised_at,
    cash_session_id,
    has_tax,
    tax_amount,
    invoice_requested,
    folio,
    created_by_staff_id,
    assigned_staff_id,
    client_request_id
  )
  VALUES (
    v_user_id,
    v_customer_id,
    COALESCE((NULLIF(BTRIM(p_payload->>'total'), ''))::numeric, 0),
    COALESCE((NULLIF(BTRIM(p_payload->>'paid_amount'), ''))::numeric, 0),
    COALESCE((NULLIF(BTRIM(p_payload->>'discount'), ''))::numeric, 0),
    COALESCE(NULLIF(BTRIM(p_payload->>'status'), ''), 'received'),
    COALESCE(NULLIF(BTRIM(p_payload->>'payment_status'), ''), 'pending'),
    COALESCE(NULLIF(BTRIM(p_payload->>'payment_method'), ''), 'cash'),
    p_payload->>'notes',
    v_promised_at,
    v_cash_session_id,
    COALESCE((NULLIF(BTRIM(p_payload->>'has_tax'), ''))::boolean, false),
    COALESCE((NULLIF(BTRIM(p_payload->>'tax_amount'), ''))::numeric, 0),
    COALESCE((NULLIF(BTRIM(p_payload->>'invoice_requested'), ''))::boolean, false),
    v_new_folio,
    v_created_by_staff_id,
    v_assigned_staff_id,
    v_client_request_id
  )
  RETURNING * INTO v_order;

  -- Insertar todas las partidas de la orden en bloque
  INSERT INTO public.order_items (
    order_id,
    user_id,
    product_id,
    product_name,
    quantity,
    price,
    pricing_type,
    total,
    cost_price,
    category,
    staff_id
  )
  SELECT
    v_order.id,
    v_user_id,
    CASE
      WHEN (elem->>'product_id') ~ '^[0-9]+$' THEN (elem->>'product_id')::bigint
      ELSE NULL
    END,
    COALESCE(
      NULLIF(BTRIM(elem->>'product_name'), ''),
      NULLIF(BTRIM(elem->>'name'), ''),
      'SERVICIO'
    ),
    COALESCE((NULLIF(BTRIM(elem->>'quantity'), ''))::numeric, 1),
    COALESCE((NULLIF(BTRIM(elem->>'price'), ''))::numeric, 0),
    COALESCE(NULLIF(BTRIM(elem->>'pricing_type'), ''), 'unit'),
    COALESCE(
      (NULLIF(BTRIM(elem->>'total'), ''))::numeric,
      COALESCE((NULLIF(BTRIM(elem->>'price'), ''))::numeric, 0) *
      COALESCE((NULLIF(BTRIM(elem->>'quantity'), ''))::numeric, 1)
    ),
    CASE
      WHEN NULLIF(BTRIM(elem->>'cost_price'), '') IS NOT NULL THEN (BTRIM(elem->>'cost_price'))::numeric
      ELSE NULL
    END,
    NULLIF(BTRIM(elem->>'category'), ''),
    COALESCE(
      CASE
        WHEN (elem->>'staff_id') ~ '^[0-9]+$' THEN (elem->>'staff_id')::bigint
        ELSE NULL
      END,
      v_assigned_staff_id
    )
  FROM jsonb_array_elements(v_items) AS elem;

  -- Descontar stock únicamente para productos físicos del mismo negocio
  UPDATE public.products p
  SET stock = p.stock - sub.qty
  FROM (
    SELECT
      (elem->>'product_id')::bigint AS product_id,
      SUM(COALESCE((NULLIF(BTRIM(elem->>'quantity'), ''))::numeric, 1)) AS qty
    FROM jsonb_array_elements(v_items) AS elem
    WHERE (elem->>'product_id') ~ '^[0-9]+$'
    GROUP BY (elem->>'product_id')::bigint
  ) sub
  WHERE p.id = sub.product_id
    AND p.user_id = v_user_id;

  RETURN to_jsonb(v_order);
END;
$$;

GRANT EXECUTE ON FUNCTION public.create_pos_order(jsonb) TO authenticated;

-- 7. Optimizar políticas RLS críticas con InitPlan ((select auth.uid()))
ALTER POLICY "Aislamiento Total SaaS" ON public.orders
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

ALTER POLICY "Aislamiento Total SaaS" ON public.order_items
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

ALTER POLICY "Users can CRUD own order items" ON public.order_items
  USING ((select auth.uid()) = user_id);

ALTER POLICY "Aislamiento Total SaaS" ON public.customers
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

ALTER POLICY "Users can CRUD own customers" ON public.customers
  USING ((select auth.uid()) = user_id);

ALTER POLICY "Aislamiento Total SaaS" ON public.folio_counters
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

ALTER POLICY "Aislamiento Total SaaS" ON public.products
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

ALTER POLICY "Users can view own products" ON public.products
  USING ((select auth.uid()) = user_id);

ALTER POLICY "Users can insert own products" ON public.products
  WITH CHECK ((select auth.uid()) = user_id);

ALTER POLICY "Users can update own products" ON public.products
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

ALTER POLICY "Users can delete own products" ON public.products
  USING ((select auth.uid()) = user_id);

ALTER POLICY "Aislamiento Total SaaS" ON public.cash_sessions
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

ALTER POLICY "Users can CRUD own cash sessions" ON public.cash_sessions
  USING ((select auth.uid()) = user_id);

ALTER POLICY "Aislamiento Total SaaS" ON public.exchange_rates
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

ALTER POLICY "Aislamiento Total SaaS" ON public.supplies
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

ALTER POLICY "Aislamiento Total SaaS" ON public.business_settings
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);

ALTER POLICY "Users can manage their own business settings" ON public.business_settings
  USING ((select auth.uid()) = user_id);
