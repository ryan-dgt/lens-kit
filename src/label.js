// Who counts as a buyer.
//
// Two different questions, two different lists:
//   ORDER_SIDS  the visit an order actually came from. Used wherever purchases are COUNTED (the
//               funnel, the ad table), so one order is never counted twice.
//   BUYER_SIDS  every visit by a person who ordered within 7 days of opening that page. Used wherever
//               BEHAVIOUR is compared (buyers against non-buyers, what predicts a purchase), so someone
//               who looks on Friday and buys on Sunday is not filed as a non-buyer on Friday.
// "Same person" = the same browser, or a browser tied to the same Shopify customer. A visit from the
// last 7 days can still turn into a purchase, so recent non-buyers are provisional.
export const BUYER_DAYS = 7;
const WINDOW = BUYER_DAYS * 864e5;
export const ORDER_SIDS = `(SELECT sid FROM ident WHERE kind = 'order')`;
export const BUYER_SIDS = `(
  SELECT sid FROM ident WHERE kind = 'order'
  UNION SELECT q.sid FROM pv q JOIN (SELECT DISTINCT o.vid, i.ts FROM ident i JOIN pv o ON o.sid = i.sid WHERE i.kind = 'order') b
        ON b.vid = q.vid AND b.ts >= q.ts AND b.ts < q.ts + ${WINDOW}
  UNION SELECT q.sid FROM ident i JOIN pv q ON q.cust = i.cust AND i.ts >= q.ts AND i.ts < q.ts + ${WINDOW}
        WHERE i.kind = 'order' AND i.cust != '' AND q.cust != '')`;
// Keep "AND q.cust != ''": the index on pv.cust only covers rows with a customer id, and SQLite will
// not use it unless the query says so on pv itself. Without it every order re-reads the whole pv table
// (orders x page views), which can make the database refuse queries. `npm test` checks this.
