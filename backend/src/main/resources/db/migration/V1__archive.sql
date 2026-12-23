-- Namespace and key binding are compatible with the Node service.
CREATE TABLE archive_config (
  id TINYINT PRIMARY KEY, identity_hash CHAR(64) NOT NULL, imported BIGINT
) ENGINE=InnoDB;
CREATE TABLE accounts (
  owner CHAR(64) PRIMARY KEY, code CHAR(8) NOT NULL UNIQUE, created BIGINT NOT NULL,
  member_until BIGINT NOT NULL DEFAULT 0, revision BIGINT NOT NULL DEFAULT 1
) ENGINE=InnoDB;
CREATE TABLE referrals (
  invitee CHAR(64) PRIMARY KEY, inviter CHAR(64) NOT NULL, created BIGINT NOT NULL,
  rewarded BIGINT, reward VARCHAR(10), INDEX(inviter),
  FOREIGN KEY(invitee) REFERENCES accounts(owner), FOREIGN KEY(inviter) REFERENCES accounts(owner)
) ENGINE=InnoDB;
CREATE TABLE orders (
  id VARCHAR(64) PRIMARY KEY, owner CHAR(64) NOT NULL, product VARCHAR(64) NOT NULL,
  price INT NOT NULL, env TINYINT NOT NULL, created BIGINT NOT NULL,
  paid BIGINT, paid_price INT, trade VARCHAR(255),
  INDEX(owner, paid), INDEX(paid, created), FOREIGN KEY(owner) REFERENCES accounts(owner)
) ENGINE=InnoDB;
-- Never assume client ids are globally unique. Payloads contain all user-entered text.
CREATE TABLE visits (
  owner CHAR(64) NOT NULL, id VARCHAR(24) NOT NULL, sequence_no BIGINT NOT NULL,
  payload MEDIUMBLOB NOT NULL, PRIMARY KEY(owner, id), INDEX(owner, sequence_no),
  FOREIGN KEY(owner) REFERENCES accounts(owner)
) ENGINE=InnoDB;
CREATE TABLE documents (
  owner CHAR(64) NOT NULL, id VARCHAR(24) NOT NULL, sequence_no BIGINT NOT NULL,
  visit_id VARCHAR(24), status VARCHAR(8) NOT NULL, payload MEDIUMBLOB NOT NULL,
  PRIMARY KEY(owner, id), INDEX(owner, sequence_no), INDEX(owner, status),
  FOREIGN KEY(owner, visit_id) REFERENCES visits(owner, id),
  FOREIGN KEY(owner) REFERENCES accounts(owner)
) ENGINE=InnoDB;
CREATE TABLE originals (
  id CHAR(64) PRIMARY KEY, owner CHAR(64) NOT NULL, doc VARCHAR(24), digest CHAR(64) NOT NULL,
  ext VARCHAR(4) NOT NULL, size BIGINT NOT NULL, expires BIGINT, ready TINYINT NOT NULL DEFAULT 0,
  UNIQUE(owner, doc), INDEX(owner, digest), INDEX(expires),
  FOREIGN KEY(owner) REFERENCES accounts(owner),
  FOREIGN KEY(owner, doc) REFERENCES documents(owner, id)
) ENGINE=InnoDB;
CREATE TABLE ocr_tasks (
  id CHAR(64) PRIMARY KEY, owner CHAR(64) NOT NULL, doc VARCHAR(24) NOT NULL,
  phase VARCHAR(12) NOT NULL, attempts INT NOT NULL DEFAULT 0,
  created BIGINT NOT NULL, due BIGINT NOT NULL, lease CHAR(64), error_code INT,
  suggestions BLOB, auto_fill BOOLEAN NOT NULL, doc_version BIGINT NOT NULL,
  UNIQUE(owner, doc), INDEX(phase, due),
  FOREIGN KEY(owner, doc) REFERENCES documents(owner, id) ON DELETE CASCADE
) ENGINE=InnoDB;
