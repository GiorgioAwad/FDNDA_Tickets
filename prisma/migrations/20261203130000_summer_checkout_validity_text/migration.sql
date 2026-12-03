BEGIN;

ALTER TABLE "events" ADD COLUMN "summerCheckoutValidityText" TEXT;

UPDATE "events"
SET "summerCheckoutValidityText" = ''
WHERE "slug" IN (
    'preventa-1-verano-2027-videna',
    'preventa-2-verano-2027-videna',
    'preventa-3-verano-2027-videna'
);

COMMIT;
