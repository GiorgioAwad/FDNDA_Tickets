BEGIN;

ALTER TABLE "events" ADD COLUMN "summerMembershipLastDay" DATE;

-- Las preventas de verano de VIDENA cierran la última semana de febrero de 2027.
UPDATE "events" AS e
SET "summerMembershipLastDay" = DATE '2027-02-21'
WHERE e."servilexSucursalCode" = '03'
  AND e."category" = 'ACADEMIA'
  AND e."membershipStartFixed" >= DATE '2027-01-01'
  AND e."membershipStartFixed" < DATE '2027-02-01'
  AND EXISTS (
    SELECT 1
    FROM "ticket_types" AS t
    WHERE t."eventId" = e."id"
      AND t."membershipScheduleKey" IN ('VERANO_2027_3X', 'VERANO_2027_2X')
  );

COMMIT;
