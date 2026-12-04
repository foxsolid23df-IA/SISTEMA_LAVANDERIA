import { supabase } from '../supabase';
import { getCurrentUser } from '../utils/authSession';

const createClientRequestId = () => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
};

const isTransientOrderError = (error) => {
  const msg = String(error?.message || error || '').toLowerCase();
  return (
    error?.name === 'AbortError' ||
    msg.includes('aborted') ||
    msg.includes('timeout') ||
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('fetch')
  );
};

export const orderService = {
  // Crear una nueva orden de lavandería de forma atómica e idempotente (1 sola transacción en BD)
  async createOrder(orderData) {
    const user = await getCurrentUser();
    if (!user) throw new Error('No authenticated user');

    if (!Array.isArray(orderData?.items) || orderData.items.length === 0) {
      throw new Error('La orden debe contener al menos un servicio o producto.');
    }

    const clientRequestId = orderData.client_request_id || createClientRequestId();
    const assignedStaffId = orderData.assigned_staff_id || null;

    const itemsPayload = orderData.items.map(item => ({
      product_id: item.product_id || null,
      product_name: item.product_name || item.name,
      quantity: item.quantity,
      price: item.price,
      pricing_type: item.pricing_type || 'unit',
      total: item.price * item.quantity,
      cost_price: item.cost_price != null ? parseFloat(item.cost_price) : null,
      category: item.category || null,
      staff_id: assignedStaffId
    }));

    const rpcPayload = {
      client_request_id: clientRequestId,
      customer_id: orderData.customer_id || null,
      total: orderData.total,
      paid_amount: orderData.paid_amount || 0,
      discount: orderData.discount || 0,
      status: orderData.status || 'received',
      payment_status: orderData.payment_status || 'pending',
      payment_method: orderData.payment_method || 'cash',
      notes: orderData.notes || null,
      promised_at: orderData.promised_at || null,
      cash_session_id: orderData.cash_session_id || null,
      has_tax: orderData.has_tax || false,
      tax_amount: orderData.tax_amount || 0,
      invoice_requested: orderData.invoice_requested || false,
      created_by_staff_id: orderData.created_by_staff_id || null,
      assigned_staff_id: assignedStaffId,
      items: itemsPayload
    };

    const MAX_ORDER_RETRIES = 3;
    let lastError = null;

    for (let attempt = 0; attempt < MAX_ORDER_RETRIES; attempt++) {
      try {
        const { data: order, error } = await supabase.rpc('create_pos_order', {
          p_payload: rpcPayload
        });

        if (!error && order) {
          return order;
        }

        lastError = error || new Error('Respuesta vacía al crear la orden');
        if (!isTransientOrderError(lastError)) {
          throw lastError;
        }
        console.warn(`[Order] Intento ${attempt + 1}/${MAX_ORDER_RETRIES} falló por red/timeout (idempotente):`, lastError.message);
      } catch (err) {
        lastError = err;
        if (!isTransientOrderError(err)) {
          throw err;
        }
        console.warn(`[Order] Excepción transitoria en intento ${attempt + 1}/${MAX_ORDER_RETRIES}:`, err.message);
      }

      if (attempt < MAX_ORDER_RETRIES - 1) {
        await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
      }
    }

    throw lastError || new Error('No se pudo registrar la orden por inestabilidad de red. Puede reintentar de forma segura.');
  },

  // Obtener órdenes activas/recientes con detalles de cliente e items
  async getOrders(options = {}) {
    const user = await getCurrentUser();
    if (!user) throw new Error('No authenticated user');

    const { limit = 300, startDate = null, endDate = null } = options;

    let query = supabase
      .from('orders')
      .select(`
        *,
        customers (name, phone, address),
        order_items (*),
        staff:created_by_staff_id (id, name, role),
        cancelled_by_staff:cancelled_by_staff_id (id, name, role),
        assigned_staff:assigned_staff_id (id, name, role)
      `)
      .eq('user_id', user.id)
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    if (startDate) {
      query = query.gte('created_at', startDate);
    }
    if (endDate) {
      query = query.lte('created_at', endDate);
    }
    if (limit && !startDate && !endDate) {
      query = query.limit(limit);
    }

    const { data, error } = await query;
    if (error) throw error;
    return data || [];
  },

  // Obtener órdenes por estado
  async getOrdersByStatus(status) {
    const user = await getCurrentUser();
    if (!user) throw new Error('No authenticated user');

    const { data, error } = await supabase
      .from('orders')
      .select(`
        *,
        customers (name, phone, address),
        order_items (*),
        staff:created_by_staff_id (id, name, role),
        assigned_staff:assigned_staff_id (id, name, role)
      `)
      .eq('user_id', user.id)
      .eq('status', status)
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    if (error) throw error;
    return data;
  },

  // Actualizar estado de una orden
  async updateOrderStatus(orderId, newStatus, staffId = null) {
    if (newStatus === 'cancelled') {
      const { data: orderDetails, error: fetchError } = await supabase
        .from('orders')
        .select(`status, order_items(product_id, quantity)`)
        .eq('id', orderId)
        .single();

      if (fetchError) throw fetchError;

      // Solo restaurar stock si no estaba ya cancelada
      if (orderDetails.status !== 'cancelled') {
        const itemsForStockUpdate = orderDetails.order_items
          .filter(item => item.product_id)
          .map(item => ({
            id: item.product_id,
            quantity: item.quantity
          }));

        if (itemsForStockUpdate.length > 0) {
          await supabase.rpc('increment_stock', { items: itemsForStockUpdate });
        }
      }

      // Actualizar estado y guardar quién canceló la orden
      const { error } = await supabase
        .from('orders')
        .update({
          status: newStatus,
          cancelled_by_staff_id: staffId || null
        })
        .eq('id', orderId);

      if (error) throw error;
      return true;
    }

    const updatePayload = { status: newStatus };

    if (newStatus === 'ready') {
      const { data: prevOrder } = await supabase
        .from('orders')
        .select('status')
        .eq('id', orderId)
        .maybeSingle();

      const isTransitioningToReady = !prevOrder || prevOrder.status !== 'ready';
      if (isTransitioningToReady) {
        updatePayload.ready_at = new Date().toISOString();
        updatePayload.ready_reminder_stage = null;
        updatePayload.last_ready_reminder_at = null;
      }
    }

    const { error } = await supabase
      .from('orders')
      .update(updatePayload)
      .eq('id', orderId);

    if (error) throw error;
    return true;
  },

  // Notificar al cliente via WhatsApp cuando su orden esta lista
  async notifyOrderReady(orderId) {
    const user = await getCurrentUser();
    if (!user) throw new Error('No authenticated user');

    const { data, error } = await supabase.functions.invoke('send-ready-reminders', {
      body: { trigger: 'ready', order_id: orderId },
    });

    if (error) {
      console.warn('[orderService] Error al invocar send-ready-reminders:', error);
      return { success: false, error };
    }

    return data;
  },

  // Eliminar una orden (soft delete - no se borra de la base de datos)
  async deleteOrder(orderId, staffId = null, reason = '') {
    // Buscar items para restaurar el stock si la orden no estaba cancelada
    const { data: orderDetails, error: fetchError } = await supabase
      .from('orders')
      .select('status, order_items(product_id, quantity)')
      .eq('id', orderId)
      .single();

    if (!fetchError && orderDetails && orderDetails.status !== 'cancelled') {
      const itemsForStockUpdate = orderDetails.order_items
        .filter(item => item.product_id)
        .map(item => ({
          id: item.product_id,
          quantity: item.quantity
        }));

      if (itemsForStockUpdate.length > 0) {
        await supabase.rpc('increment_stock', { items: itemsForStockUpdate });
      }
    }

    // Soft delete: marcar como eliminada sin borrar datos
    const { error: orderError } = await supabase
      .from('orders')
      .update({
        deleted_at: new Date().toISOString(),
        deleted_by_staff_id: staffId || null,
        deletion_reason: reason || 'Eliminada por administrador',
        status: 'deleted'
      })
      .eq('id', orderId);

    if (orderError) throw orderError;
    return true;
  },

  // Actualizar pago de una orden
  async updateOrderPayment(orderId, paymentData) {
    const { error } = await supabase
      .from('orders')
      .update({
        paid_amount: paymentData.paid_amount,
        payment_status: paymentData.payment_status,
        payment_method: paymentData.payment_method || 'cash'
      })
      .eq('id', orderId);

    if (error) throw error;
    return true;
  },

  // Actualizar solo el método de pago de una orden
  async updateOrderPaymentMethod(orderId, newMethod) {
    const { error } = await supabase
      .from('orders')
      .update({ payment_method: newMethod })
      .eq('id', orderId);

    if (error) throw error;
    return true;
  },

  // Obtener órdenes de hoy
  async getTodayOrders() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const { data, error } = await supabase
      .from('orders')
      .select('*')
      .gte('created_at', today.toISOString())
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    if (error) throw error;
    return data || [];
  },

  // Obtener órdenes en un rango de fechas
  async getOrdersInRange(startTime, endTime, terminalId = null) {
    const user = await getCurrentUser();
    if (!user) throw new Error('No authenticated user');

    let query = supabase
      .from('orders')
      .select(`
        *,
        customers (name, phone, address),
        order_items (*),
        staff:created_by_staff_id (id, name, role),
        assigned_staff:assigned_staff_id (id, name, role)
      `)
      .gte('created_at', startTime)
      .lte('created_at', endTime)
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    // Since orders don't have terminal_id DIRECTLY in this version of the schema, 
    // we would need a join if we wanted to filter by terminal. 
    // However, for reports, searching by time range is usually enough.
    // If sessions are used, we can filter by session_id in the future.

    const { data: orders, error } = await query;
    if (error) throw error;
    return orders || [];
  },

  // Obtener órdenes desde una fecha
  async getOrdersSince(startTime, terminalId = null) {
    if (!startTime) return [];

    const user = await getCurrentUser();

    let query = supabase
      .from('orders')
      .select(`
        *,
        customers (name, phone, address),
        order_items (*),
        staff:created_by_staff_id (id, name, role),
        assigned_staff:assigned_staff_id (id, name, role)
      `)
      .gte('created_at', startTime)
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    if (user) {
      query = query.eq('user_id', user.id);
    }

    const { data: orders, error } = await query;

    if (error) throw error;
    return orders || [];
  },

  // Obtener órdenes por sesión de caja
  async getOrdersBySession(sessionId) {
    if (!sessionId) return [];

    const user = await getCurrentUser();

    let query = supabase
      .from('orders')
      .select(`
        *,
        customers (name, phone, address),
        order_items (*),
        staff:created_by_staff_id (id, name, role),
        assigned_staff:assigned_staff_id (id, name, role)
      `)
      .eq('cash_session_id', sessionId)
      .is('deleted_at', null);

    if (user) {
      query = query.eq('user_id', user.id);
    }

    const { data, error } = await query;
    if (error) throw error;
    return data || [];
  },

  // Obtener estadísticas generales de órdenes
  async getStatistics(signal) {
    const user = await getCurrentUser();
    if (!user) throw new Error("No authenticated user");

    const ahora = new Date();

    // Usar instancias separadas para evitar mutación
    const inicioDelDia = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate(), 0, 0, 0, 0).toISOString();
    const finDelDia = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate(), 23, 59, 59, 999).toISOString();

    const diaActual = ahora.getDay();
    const diferencia = diaActual === 0 ? 6 : diaActual - 1;
    const inicioSemana = new Date(ahora);
    inicioSemana.setDate(ahora.getDate() - diferencia);
    inicioSemana.setHours(0, 0, 0, 0);

    const inicioMes = new Date(ahora.getFullYear(), ahora.getMonth(), 1).toISOString();

    let query = supabase
      .from('orders')
      .select('total, paid_amount, created_at')
      .eq('user_id', user.id)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(2000);

    if (signal) query = query.abortSignal(signal);

    const { data: todasOrdenes, error } = await query;
    if (error) throw error;

    const calculos = (data) => ({
      count: data.length,
      total: data.reduce((sum, o) => sum + (parseFloat(o.total) || 0), 0),
      collected: data.reduce((sum, o) => sum + (parseFloat(o.paid_amount) || 0), 0)
    });

    const totales = calculos(todasOrdenes);
    const hoy = calculos(todasOrdenes.filter(o => new Date(o.created_at) >= new Date(inicioDelDia)));
    const semana = calculos(todasOrdenes.filter(o => new Date(o.created_at) >= inicioSemana));
    const mes = calculos(todasOrdenes.filter(o => new Date(o.created_at) >= new Date(inicioMes)));

    return {
      ordenesTotales: totales.count,
      ingresosTotales: totales.total,
      recaudadoTotal: totales.collected,
      ordenesDeHoy: hoy.count,
      ingresosDeHoy: hoy.total,
      recaudadoHoy: hoy.collected,
      ordenesSemana: semana.count,
      ingresosSemana: semana.total,
      ingresosMes: mes.total
    };
  },

  // Obtener top servicios más solicitados (últimos 30 días para optimización)
  async getTopServices(limit = 5, signal) {
    const user = await getCurrentUser();
    if (!user) return [];

    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    let query = supabase
      .from('order_items')
      .select('product_name, quantity, price, total, orders!inner(created_at)')
      .eq('user_id', user.id)
      .gte('orders.created_at', thirtyDaysAgo.toISOString());

    if (signal) query = query.abortSignal(signal);

    const { data: items, error } = await query;
    if (error) throw error;

    const serviciosMap = {};
    items.forEach(item => {
      const nombre = item.product_name;
      if (!serviciosMap[nombre]) {
        serviciosMap[nombre] = { name: nombre, cantidad: 0, ingresos: 0 };
      }
      serviciosMap[nombre].cantidad += parseFloat(item.quantity) || 0;
      serviciosMap[nombre].ingresos += parseFloat(item.total) || 0;
    });

    return Object.values(serviciosMap)
      .sort((a, b) => b.cantidad - a.cantidad)
      .slice(0, limit)
      .map((s, i) => ({ id: i + 1, ...s }));
  },

  // Ventas semanales de órdenes (Optimizadas con filtro en memoria consistente)
  async getWeeklyOrdersData(signal) {
    const user = await getCurrentUser();
    if (!user) return [0, 0, 0, 0, 0, 0, 0];

    const ahora = new Date();
    const diaActual = ahora.getDay();
    const diasHastaLunes = diaActual === 0 ? 6 : diaActual - 1;
    const inicioSemana = new Date(ahora);
    inicioSemana.setDate(ahora.getDate() - diasHastaLunes);
    inicioSemana.setHours(0, 0, 0, 0);

    let query = supabase
      .from('orders')
      .select('total, created_at')
      .eq('user_id', user.id)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(2000);

    if (signal) query = query.abortSignal(signal);

    const { data: orders, error } = await query;
    if (error) throw error;

    const data = [0, 0, 0, 0, 0, 0, 0];
    orders.forEach(o => {
      const fechaOrden = new Date(o.created_at);
      if (fechaOrden >= inicioSemana) {
        const d = (fechaOrden.getDay() + 6) % 7; // Lun=0...Dom=6
        data[d] += parseFloat(o.total) || 0;
      }
    });
    return data;
  },

  // Estadísticas por rango para órdenes
  async getStatisticsByDateRange(fechaInicio, fechaFin, signal) {
    let query = supabase.from('orders').select('total, paid_amount, created_at').is('deleted_at', null);
    if (fechaInicio) query = query.gte('created_at', fechaInicio);
    if (fechaFin) {
      const d = new Date(fechaFin);
      d.setHours(23, 59, 59, 999);
      query = query.lte('created_at', d.toISOString());
    }

    if (signal) query = query.abortSignal(signal);

    const { data, error } = await query;
    if (error) throw error;

    return {
      ventasEnRango: data.length,
      ingresosEnRango: data.reduce((sum, o) => sum + (parseFloat(o.total) || 0), 0),
      recaudadoEnRango: data.reduce((sum, o) => sum + (parseFloat(o.paid_amount) || 0), 0),
      fechaInicio: fechaInicio || 'Inicio',
      fechaFin: fechaFin || 'Fin'
    };
  },

  // Obtener estadísticas de cancelaciones
  async getCancellationStatistics(signal) {
    const user = await getCurrentUser();
    if (!user) return { count: 0, total: 0, byMethod: {} };

    const ahora = new Date();
    const inicioDelDia = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate(), 0, 0, 0, 0).toISOString();
    const inicioSemana = new Date(ahora);
    const diaActual = ahora.getDay();
    const diferencia = diaActual === 0 ? 6 : diaActual - 1;
    inicioSemana.setDate(ahora.getDate() - diferencia);
    inicioSemana.setHours(0, 0, 0, 0);
    const inicioMes = new Date(ahora.getFullYear(), ahora.getMonth(), 1).toISOString();

    let query = supabase
      .from('orders')
      .select('total, payment_method, created_at, status')
      .eq('user_id', user.id)
      .eq('status', 'cancelled')
      .order('created_at', { ascending: false });

    if (signal) query = query.abortSignal(signal);

    const { data: cancelledOrders, error } = await query;
    if (error) throw error;

    const allCancelled = cancelledOrders || [];

    // Calcular estadísticas
    const todayCancelled = allCancelled.filter(o => new Date(o.created_at) >= new Date(inicioDelDia));
    const weekCancelled = allCancelled.filter(o => new Date(o.created_at) >= inicioSemana);
    const monthCancelled = allCancelled.filter(o => new Date(o.created_at) >= new Date(inicioMes));

    const calculateStats = (orders) => ({
      count: orders.length,
      total: orders.reduce((sum, o) => sum + (parseFloat(o.total) || 0), 0),
      byMethod: orders.reduce((acc, order) => {
        const method = order.payment_method || 'unknown';
        acc[method] = (acc[method] || 0) + (parseFloat(order.total) || 0);
        return acc;
      }, {})
    });

    return {
      all: calculateStats(allCancelled),
      today: calculateStats(todayCancelled),
      week: calculateStats(weekCancelled),
      month: calculateStats(monthCancelled)
    };
  },

  // Obtener órdenes con saldo pendiente (cuentas por cobrar)
  async getPendingOrders(signal) {
    const user = await getCurrentUser();
    if (!user) return [];

    let query = supabase
      .from('orders')
      .select(`
        id, folio, total, paid_amount, payment_status, status,
        promised_at, created_at, notes, payment_method,
        customer:customers(id, name, phone, address)
      `)
      .eq('user_id', user.id)
      .neq('payment_status', 'paid')
      .not('status', 'in', '("cancelled","deleted")')
      .order('created_at', { ascending: false });

    if (signal) query = query.abortSignal(signal);

    const { data, error } = await query;
    if (error) throw error;

    // Filtrar en JS donde balance > 0 (por si hay inconsistencias)
    const pendientes = (data || []).filter(o => {
      const balance = (parseFloat(o.total) || 0) - (parseFloat(o.paid_amount) || 0);
      return balance > 0;
    });

    return pendientes.map(o => ({
      ...o,
      balance: (parseFloat(o.total) || 0) - (parseFloat(o.paid_amount) || 0)
    }));
  },

  // Obtener resumen agrupado por cliente
  async getPendingAccountsSummary(signal) {
    const orders = await this.getPendingOrders(signal);
    const map = new Map();

    orders.forEach(o => {
      const cust = o.customer;
      const cid = cust?.id || 'sin-cliente';
      if (!map.has(cid)) {
        map.set(cid, {
          customer_id: cid,
          customer_name: cust?.name || 'SIN CLIENTE',
          customer_phone: cust?.phone || '',
          orders: [],
          total_debt: 0,
          order_count: 0,
          last_order_date: null
        });
      }
      const entry = map.get(cid);
      entry.orders.push(o);
      entry.total_debt += o.balance;
      entry.order_count++;
      if (!entry.last_order_date || new Date(o.created_at) > new Date(entry.last_order_date)) {
        entry.last_order_date = o.created_at;
      }
    });

    return Array.from(map.values())
      .sort((a, b) => b.total_debt - a.total_debt);
  }
};
